import { useRef, useState, type JSX } from "react";
import { FileText, Film, Loader2, Sparkles, Upload } from "@/icons/lucide-compat";
import { useProjectStore } from "../../../stores/project-store";
import { useSkillsStore } from "../../../stores/skills-store";
import { useVideogenJobsStore } from "../../../stores/videogen-jobs-store";
import { toast } from "../../../stores/notification-store";
import { createVideogenJob } from "../../../services/server-ai/agents";
import { generatePptPlan, type PptDeck } from "../../../services/server-ai/ppt";

const inputClass =
  "w-full rounded-md border border-border bg-bg-1 px-2 py-1.5 text-[11px] text-fg outline-none placeholder:text-fg-muted focus:border-accent/60";
const primaryButton =
  "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-accent px-2.5 py-1.5 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50";
const ghostButton =
  "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-bg-1 px-2.5 py-1.5 text-[11px] text-fg-2 transition-colors hover:text-fg disabled:opacity-50";

const ASPECTS = ["16:9", "9:16", "1:1", "4:5"] as const;

/**
 * PPT + 口播：上传 Markdown → 拆成「一屏一观点」的幻灯片分镜 → 每页带口播稿 →
 * 直接创建成片任务（在「视频生成」页签查看进度）。
 */
export function PptStudioPanel(): JSX.Element {
  const projectId = useProjectStore((state) => state.project.id);
  const fileRef = useRef<HTMLInputElement>(null);
  const [docName, setDocName] = useState<string | null>(null);
  const [markdown, setMarkdown] = useState("");
  const [title, setTitle] = useState("");
  const [slideCount, setSlideCount] = useState(6);
  const [aspectRatio, setAspectRatio] = useState<(typeof ASPECTS)[number]>("16:9");
  const [generating, setGenerating] = useState(false);
  const [queueing, setQueueing] = useState(false);
  const [deck, setDeck] = useState<PptDeck | null>(null);
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof generatePptPlan>>["plan"] | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);

  const pickDocument = async (file: File | null): Promise<void> => {
    if (!file) return;
    if (file.size > 2_000_000) {
      toast.warning("文档过大", "PPT 文档请控制在 2 MB 以内，或拆分后再上传。");
      return;
    }
    try {
      const content = await file.text();
      setDocName(file.name);
      setMarkdown(content);
      setDeck(null);
      setPlan(null);
      setWarning(null);
      setJobId(null);
    } catch (error) {
      toast.error("读取文档失败", error instanceof Error ? error.message : undefined);
    }
  };

  const handleGenerate = async (): Promise<void> => {
    if (!markdown.trim()) {
      toast.warning("先上传或粘贴 Markdown 文档", "PPT + 口播需要一篇 MD 文档作为母本。");
      return;
    }
    setGenerating(true);
    setWarning(null);
    setJobId(null);
    try {
      const skills = useSkillsStore.getState().activeSkillInputs("video");
      const result = await generatePptPlan({
        markdown: markdown.trim(),
        title: title.trim() || undefined,
        slideCount,
        aspectRatio,
        skills,
      });
      setDeck(result.deck);
      setPlan(result.plan);
      setWarning(result.warning ?? null);
      toast.success("已生成 PPT 口播方案", `${result.deck.slides.length} 页 · 约 ${Math.round(result.plan.estimatedDurationSec)} 秒`);
    } catch (error) {
      toast.error("生成 PPT 方案失败", error instanceof Error ? error.message : undefined);
    } finally {
      setGenerating(false);
    }
  };

  const handleQueue = async (): Promise<void> => {
    if (!plan) return;
    setQueueing(true);
    try {
      const job = await createVideogenJob(plan, undefined, projectId);
      const store = useVideogenJobsStore.getState();
      store.upsertJob(job);
      store.subscribe(job.id);
      setJobId(job.id);
      toast.success("PPT 口播成片已排队", `任务 ${job.id.slice(0, 8)} · 可在「视频生成」查看进度`);
    } catch (error) {
      toast.error("创建成片任务失败", error instanceof Error ? error.message : undefined);
    } finally {
      setQueueing(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
        <section className="rounded-lg border border-border bg-bg-2/50 p-2.5">
          <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-fg">
            <FileText size={12} aria-hidden /> PPT + 口播
            <span className="ml-auto text-[10px] font-normal text-fg-muted">MD 文档 → 幻灯片分镜 → 口播成片</span>
          </div>
          <textarea
            value={markdown}
            onChange={(event) => {
              setMarkdown(event.target.value);
              setDeck(null);
              setPlan(null);
              setWarning(null);
            }}
            rows={8}
            placeholder="上传 .md 文档，或直接粘贴 Markdown（# 一级标题 / ## 小节 / - 要点）…"
            className={`${inputClass} mb-1.5 resize-y leading-relaxed`}
          />
          <div className="mb-1.5 flex items-center gap-1.5">
            <button type="button" className={ghostButton} onClick={() => fileRef.current?.click()} disabled={generating}>
              <Upload size={12} aria-hidden /> {docName ? `已上传：${docName}` : "上传 MD 文档"}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".md,.markdown,.txt,text/markdown,text/plain"
              className="hidden"
              onChange={(event) => {
                void pickDocument(event.target.files?.[0] ?? null);
                event.target.value = "";
              }}
            />
            <input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="标题（可选）"
              className={inputClass}
            />
          </div>
          <div className="mb-2 flex items-center gap-1.5">
            <label className="flex items-center gap-1 text-[10px] text-fg-muted">
              页数
              <input
                type="number"
                min={2}
                max={30}
                value={slideCount}
                onChange={(event) => setSlideCount(Math.max(2, Math.min(30, Number(event.target.value) || 6)))}
                className={`${inputClass} w-16`}
              />
            </label>
            <label className="flex items-center gap-1 text-[10px] text-fg-muted">
              画幅
              <select
                value={aspectRatio}
                onChange={(event) => setAspectRatio(event.target.value as (typeof ASPECTS)[number])}
                className={`${inputClass} w-20`}
              >
                {ASPECTS.map((ratio) => (
                  <option key={ratio} value={ratio}>{ratio}</option>
                ))}
              </select>
            </label>
            <button type="button" className={`${primaryButton} ml-auto`} onClick={() => void handleGenerate()} disabled={generating}>
              {generating ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Sparkles size={12} aria-hidden />}
              生成 PPT 口播方案
            </button>
          </div>
          <p className="text-[10px] leading-relaxed text-fg-muted">
            使用当前启用的创作技能（AI FDE Hub 视频剧本 / 导演技能）拆页并写口播稿；不编造事实，画面提示词不含文字与水印。
          </p>
        </section>

        {warning && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[10px] leading-relaxed text-amber-400">
            {warning}
          </div>
        )}

        {deck && plan && (
          <>
            <section className="rounded-lg border border-border bg-bg-2/40 p-2.5">
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12px] font-semibold text-fg">{deck.title}</div>
                  <div className="mt-0.5 text-[10px] text-fg-muted">
                    {deck.slides.length} 页 · {deck.aspectRatio} · 约 {Math.round(plan.estimatedDurationSec)} 秒 · 每页自带口播稿
                  </div>
                </div>
                <button type="button" className={primaryButton} onClick={() => void handleQueue()} disabled={queueing}>
                  {queueing ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Film size={12} aria-hidden />}
                  创建成片任务
                </button>
              </div>
              {jobId && (
                <div className="mt-2 rounded-md border border-green-500/30 bg-green-500/10 px-2 py-1.5 text-[10px] text-green-400">
                  任务 {jobId.slice(0, 8)} 已排队，可在「视频生成」页签查看进度与成片。
                </div>
              )}
            </section>

            <ol className="space-y-1.5">
              {deck.slides.map((slide, index) => (
                <li key={slide.id} className="rounded-lg border border-border bg-bg-1 px-2.5 py-2">
                  <div className="flex items-center gap-1.5">
                    <span className="rounded bg-bg-2 px-1 py-0.5 text-[10px] text-fg-muted">{index + 1}</span>
                    <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-fg">{slide.title}</span>
                    <span className="rounded bg-bg-2 px-1 py-0.5 text-[10px] text-fg-muted">{slide.layout}</span>
                    <span className="shrink-0 text-[10px] text-fg-muted">{Math.round(slide.durationSec)}s</span>
                  </div>
                  {slide.bullets.length > 0 && (
                    <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[10px] leading-snug text-fg-2">
                      {slide.bullets.map((bullet, bulletIndex) => (
                        <li key={`${slide.id}-${bulletIndex}`}>{bullet}</li>
                      ))}
                    </ul>
                  )}
                  <p className="mt-1.5 rounded bg-bg-2/60 px-2 py-1 text-[10px] leading-relaxed text-fg-muted">
                    口播：{slide.narration}
                  </p>
                </li>
              ))}
            </ol>
          </>
        )}

        {!deck && !generating && (
          <p className="px-1 py-6 text-center text-[11px] leading-relaxed text-fg-muted">
            上传或粘贴 Markdown，生成「一屏一观点」的 PPT 分镜和口播稿，再一键创建成片任务。
          </p>
        )}
      </div>
    </div>
  );
}

export default PptStudioPanel;
