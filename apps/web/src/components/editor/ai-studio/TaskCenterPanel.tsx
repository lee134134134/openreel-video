import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { RefreshCw, ExternalLink, AlertCircle, CheckCircle2, Clock, Loader2, XCircle, PauseCircle, PlayCircle } from "@/icons/lucide-compat";
import { ToolcraftButton as Button } from "@openreel/ui";
import { listTasks, type UnifiedTask } from "../../../services/server-ai/tasks";
import { getServerUrl } from "../../../services/server-ai/api";
import { useProjectStore } from "../../../stores/project-store";

const DOMAINS: Array<{ id: string; label: string }> = [
  { id: "", label: "全部" },
  { id: "videogen", label: "视频" },
  { id: "tts", label: "配音" },
  { id: "render", label: "渲染" },
  { id: "publish", label: "发布" },
];

const STATUSES: Array<{ id: string; label: string }> = [
  { id: "", label: "全部状态" },
  { id: "queued", label: "排队中" },
  { id: "running", label: "进行中" },
  { id: "succeeded", label: "已完成" },
  { id: "failed", label: "失败" },
  { id: "cancelled", label: "已取消" },
];

function statusIcon(status: string): JSX.Element {
  if (status === "succeeded") return <CheckCircle2 size={12} className="text-status-success" aria-hidden />;
  if (status === "failed") return <XCircle size={12} className="text-status-error" aria-hidden />;
  if (status === "cancelled") return <XCircle size={12} className="text-fg-muted" aria-hidden />;
  if (status === "running") return <Loader2 size={12} className="animate-spin text-accent" aria-hidden />;
  return <Clock size={12} className="text-fg-muted" aria-hidden />;
}

function statusLabel(status: string): string {
  return STATUSES.find((s) => s.id === status)?.label ?? status;
}

function formatTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", { hour12: false });
}

const ACTIVE_POLL_MS = 15000;
const IDLE_POLL_MS = 60000;
const MAX_POLL_MS = 60000;

function hasActiveTasks(items: UnifiedTask[]): boolean {
  return items.some((task) => task.status === "queued" || task.status === "running");
}


function actionLabel(action: string): string {
  if (action === "cancel") return "取消任务";
  if (action === "retry") return "重试任务";
  return action;
}

function resolveActionEndpoint(domain: string, id: string, action: string): string | null {
  const eid = encodeURIComponent(id);
  if (domain === "videogen" && action === "cancel") return `/api/videogen/jobs/${eid}/cancel`;
  if (domain === "videogen" && action === "retry") return `/api/videogen/jobs/${eid}/retry`;
  if (domain === "tts" && action === "cancel") return `/api/tts/jobs/${eid}/cancel`;
  if (domain === "tts" && action === "retry") return `/api/tts/jobs/${eid}/retry`;
  if (domain === "render" && action === "cancel") return `/api/render/jobs/${eid}/cancel`;
  if (domain === "publish" && action === "cancel") return `/api/publish/records/${eid}/cancel`;
  return null;
}
interface TaskCenterPanelProps {
  onOpenTask?: (task: UnifiedTask) => void;
  onOpenPublish?: () => void;
}

export function TaskCenterPanel({ onOpenTask, onOpenPublish }: TaskCenterPanelProps): JSX.Element {
  const projectId = useProjectStore((s) => s.project.id);
  const [items, setItems] = useState<UnifiedTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [domain, setDomain] = useState("");
  const [status, setStatus] = useState("");
  const [onlyCurrentProject, setOnlyCurrentProject] = useState(true);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [actionKey, setActionKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
  const [refreshErrorCount, setRefreshErrorCount] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const copyTaskId = useCallback(async (id: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(id);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
    } catch {
      setActionError("复制失败：浏览器未授权剪贴板");
    }
  }, []);

  const copyDetailUrl = useCallback(async (task: UnifiedTask) => {
    const url = `${getServerUrl()}${task.detailUrl}`;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(url);
      setCopiedId(`url:${task.id}`);
      window.setTimeout(() => setCopiedId((cur) => (cur === `url:${task.id}` ? null : cur)), 1500);
    } catch {
      setActionError("复制详情链接失败：浏览器未授权剪贴板");
    }
  }, []);

  const load = useCallback(async (cursor?: string, append = false) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    setError(null);
    try {
      const res = await listTasks({
        domain: domain || undefined,
        status: status || undefined,
        projectId: onlyCurrentProject ? projectId : undefined,
        limit: 30,
        cursor,
      });
      setItems((prev) => (append ? [...prev, ...res.items] : res.items));
      setNextCursor(res.nextCursor);
      setLastUpdatedAt(new Date().toISOString());
      setRefreshErrorCount(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载任务失败");
      setRefreshErrorCount((c) => c + 1);
      // keep previous items on refresh failure so users can still see stale state
    } finally {
      setLoading(false);
      inFlightRef.current = false;
    }
  }, [domain, status, onlyCurrentProject, projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!autoRefresh) return;
    const base = hasActiveTasks(items) ? ACTIVE_POLL_MS : IDLE_POLL_MS;
    const backoff = refreshErrorCount > 0 ? Math.min(MAX_POLL_MS, base * Math.pow(2, Math.min(refreshErrorCount, 2))) : base;
    const timer = window.setTimeout(() => {
      void load();
    }, backoff);
    return () => window.clearTimeout(timer);
  }, [autoRefresh, items, refreshErrorCount, load]);

  const runAction = useCallback(async (task: UnifiedTask, action: string) => {
    const endpoint = resolveActionEndpoint(task.domain, task.id, action);
    if (!endpoint) {
      setActionError(`暂不支持在此处执行：${action}（${task.domain}）。可打开 API 详情查看。`);
      return;
    }
    const ok = window.confirm(`确认对任务「${task.title}」执行「${actionLabel(action)}」吗？\n\n将调用既有领域 API：${endpoint}\n该操作可能中断或重新触发任务（不会删除历史记录）。`);
    if (!ok) return;
    const key = `${task.id}:${action}`;
    setActionKey(key);
    setActionError(null);
    try {
      const res = await fetch(`${getServerUrl()}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (!res.ok) {
        let msg = `请求失败（${res.status}）`;
        try {
          const body = await res.json();
          const m = body?.message ?? body?.error?.message ?? body?.error ?? body?.detail;
          if (typeof m === "string" && m.trim()) msg = m;
        } catch { /* ignore */ }
        throw new Error(msg);
      }
      await load();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const code = e && typeof e === "object" && "code" in e ? (e as { code?: string }).code : undefined;
      setActionError(code ? `${msg} (${code})` : msg);
    } finally {
      setActionKey(null);
    }
  }, [load]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/70 px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="text-[12px] font-medium text-fg">任务中心</div>
          <div className="text-[10px] text-fg-muted">
            跨视频/配音/渲染/发布查询状态；操作以各领域详情页为准。
            {lastUpdatedAt ? ` 最近刷新：${formatTime(lastUpdatedAt)}` : ""}{autoRefresh ? " · 自动刷新开启" : " · 自动刷新已暂停"}
          </div>
        </div>
        <Button
          label={autoRefresh ? "暂停" : "自动刷新"}
          size="sm"
          variant="ghost"
          icon={autoRefresh ? <PauseCircle size={12} aria-hidden /> : <PlayCircle size={12} aria-hidden />}
          onClick={() => setAutoRefresh((v) => !v)}
          isDisabled={loading && !autoRefresh}
        />
        <Button
          label="刷新"
          size="sm"
          variant="ghost"
          icon={<RefreshCw size={12} className={loading ? "animate-spin" : ""} aria-hidden />}
          onClick={() => void load()}
          isDisabled={loading}
        />
      </div>

      <div className="flex shrink-0 flex-wrap gap-1.5 border-b border-border/50 px-3 py-2">
        <select
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          className="rounded-md border border-border bg-bg-2 px-2 py-1 text-[11px] text-fg"
          aria-label="任务领域"
        >
          {DOMAINS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className="rounded-md border border-border bg-bg-2 px-2 py-1 text-[11px] text-fg"
          aria-label="任务状态"
        >
          {STATUSES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        <label className="inline-flex items-center gap-1 text-[11px] text-fg-muted">
          <input type="checkbox" checked={onlyCurrentProject} onChange={(e) => setOnlyCurrentProject(e.target.checked)} />
          仅当前项目
        </label>
      </div>

      {error && (
        <div className="mx-3 mt-2 flex items-start gap-2 rounded-md border border-status-error/30 bg-status-error/10 px-2 py-2 text-[11px] text-status-error" role="alert">
          <AlertCircle size={13} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1">
            {error}
            {items.length > 0 ? <div className="mt-0.5 text-fg-muted">已保留上次成功加载的数据（可能过期）。</div> : null}
          </div>
        </div>
      )}
      {!error && actionError && (
        <div className="mx-3 mt-2 flex items-start gap-2 rounded-md border border-status-error/30 bg-status-error/10 px-2 py-2 text-[11px] text-status-error" role="alert">
          <AlertCircle size={13} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1">操作失败：{actionError}</div>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {!loading && !error && items.length === 0 && (
          <div className="rounded-md border border-dashed border-border px-3 py-6 text-center text-[11px] text-fg-muted">
            暂无任务记录。创建视频/配音/渲染/发布任务后会显示在这里。
          </div>
        )}

        <div className="space-y-2">
          {items.map((task) => (
            <div key={`${task.domain}-${task.id}`} className="rounded-md border border-border bg-bg-2/40 px-2.5 py-2">
              <div className="flex items-start gap-2">
                <div className="mt-0.5 shrink-0">{statusIcon(task.status)}</div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[11px] font-medium text-fg" title={task.title}>{task.title}</span>
                    <span className="shrink-0 rounded bg-bg-3 px-1.5 py-0.5 text-[9px] text-fg-muted">{task.domain}</span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-[10px] text-fg-muted">
                    <span>{statusLabel(task.status)}</span>
                    <span>{task.progress == null ? "进度未知" : `${Math.round(task.progress * 100)}%`}</span>
                    {task.stage ? <span title={task.stage}>阶段：{task.stage}</span> : null}
                    <span>更新：{formatTime(task.updatedAt)}</span>
                  </div>
                  {task.creativeTaskId ? (
                    <div className="mt-0.5 truncate text-[9px] text-fg-muted/80" title={task.creativeTaskId}>
                      任务ID：{task.creativeTaskId}
                    </div>
                  ) : null}
                  {task.error ? (
                    <div className="mt-1 line-clamp-2 text-[10px] text-status-error" title={task.error}>{task.error}</div>
                  ) : null}
                  {task.availableActions?.length ? (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {task.availableActions.map((action) => {
                        const supported = Boolean(resolveActionEndpoint(task.domain, task.id, action));
                        const key = `${task.id}:${action}`;
                        const busy = actionKey === key;
                        return supported ? (
                          <Button
                            key={action}
                            size="sm"
                            variant={action === "cancel" ? "ghost" : "secondary"}
                            className="h-6 px-2 text-[10px]"
                            disabled={busy || actionKey !== null}
                            title={`将调用既有领域 API（需确认）：${actionLabel(action)}`}
                            onClick={() => void runAction(task, action)}
                          >
                            {busy ? <Loader2 size={10} className="mr-1 animate-spin" aria-hidden /> : null}
                            {actionLabel(action)}
                          </Button>
                        ) : (
                          <span
                            key={action}
                            className="rounded border border-border px-1 py-0.5 text-[9px] text-fg-muted"
                            title="该动作暂未接入任务中心受控执行，请打开 API 详情或对应领域页面处理"
                          >
                            可操作：{action}
                          </span>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    className="rounded px-1.5 py-1 text-[10px] text-fg-muted hover:bg-bg-3 hover:text-fg"
                    title={`复制任务ID：${task.id}`}
                    onClick={() => { void copyTaskId(task.id); }}
                  >
                    {copiedId === task.id ? "已复制" : "复制ID"}
                  </button>
                  <button
                    type="button"
                    className="rounded px-1.5 py-1 text-[10px] text-fg-muted hover:bg-bg-3 hover:text-fg"
                    title="复制任务详情 API 链接"
                    onClick={() => { void copyDetailUrl(task); }}
                  >
                    {copiedId === `url:${task.id}` ? "已复制链接" : "复制链接"}
                  </button>
                  {onOpenTask && (task.domain === "videogen" || task.domain === "tts" || task.domain === "render" || (task.domain === "publish" && task.target?.type === "publish-record")) && (
                    <button
                      type="button"
                      className="rounded px-1.5 py-1 text-[10px] text-fg-muted hover:bg-bg-3 hover:text-fg"
                      title={task.domain === "publish" ? "打开发布中心并定位到该发布记录" : task.domain === "render" ? "打开渲染任务详情并定位" : "打开当前项目中的对应工作流并定位到此任务"}
                      onClick={() => onOpenTask(task)}
                    >
                      打开并定位
                    </button>
                  )}
                  {onOpenPublish && task.domain === "publish" && !(task.target?.type === "publish-record") && (
                    <button
                      type="button"
                      className="rounded border border-border px-1.5 py-0.5 text-[10px] text-fg-muted hover:bg-bg-3 hover:text-fg"
                      title="打开发布中心查看发布记录（不保证定位到具体记录）"
                      onClick={() => onOpenPublish()}
                    >
                      打开发布记录
                    </button>
                  )}
                  <button
                    type="button"
                    className="rounded p-1 text-fg-muted hover:bg-bg-3 hover:text-fg"
                    title="打开任务详情（API JSON，新窗口）；具体任务的应用内定位待后续接入"
                    onClick={() => window.open(`${getServerUrl()}${task.detailUrl}`, "_blank", "noopener,noreferrer")}
                  >
                    <ExternalLink size={12} aria-hidden />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>

        {nextCursor && (
          <div className="pt-2">
            <Button
              label={loading ? "加载中..." : "加载更多"}
              size="sm"
              variant="secondary"
              onClick={() => void load(nextCursor, true)}
              isDisabled={loading}
            />
          </div>
        )}
      </div>
    </div>
  );
}
