import { ActionExecutor } from "@openreel/core";
import { CAPABILITY_MANIFEST } from "@openreel/core/capabilities/manifest";
import { editSnapshot, type EditSnapshot } from "@openreel/core/actions/handlers/edit-snapshot";
import { createPortableEdit } from "@openreel/core/editing/portable-project";
import { PROJECT_DOCUMENT_VERSION } from "@openreel/core/storage/project-document";
import { TitleEngine } from "@openreel/core/text/title-engine";
import type { Project, Action } from "@openreel/core";
import type { EditingHost, TxnHandle, TextOverlayOptions, UpdateTextOverlayOptions } from "@openreel/agent";
import { useProjectStore } from "../../stores/project-store";
import { useUIStore } from "../../stores/ui-store";
import { getMediaBridge, initializeMediaBridge } from "../../bridges/media-bridge";
import { apiRequest, ServerApiError } from "../server-ai/api";

export function cloneEditSnapshot(snapshot: EditSnapshot): EditSnapshot {
  return { ...JSON.parse(JSON.stringify({ ...snapshot, mediaLibrary: undefined })), mediaLibrary: { items: snapshot.mediaLibrary.items.map((m) => ({ ...m })) } } as EditSnapshot;
}
const blobRevisions = new WeakMap<Blob, number>();
let nextBlobRevision = 0;
const blobRevision = (blob: Blob | null): number => { if (!blob) return 0; if (!blobRevisions.has(blob)) blobRevisions.set(blob, ++nextBlobRevision); return blobRevisions.get(blob)!; };
export function projectRevision(project: Project): string {
  return JSON.stringify({ ...editSnapshot(project), mediaLibrary: { items: project.mediaLibrary.items.map((m) => ({ id: m.id, name: m.name, metadata: m.metadata, sourceFile: m.sourceFile, blobRevision: blobRevision(m.blob) })) }, id: project.id, modifiedAt: project.modifiedAt });
}

export interface ServerProjectSaveResult {
  id: string;
  title: string;
  updatedAt?: string;
  version?: number;
}

export class ProjectVersionConflictError extends Error {
  constructor(
    readonly baseVersion: number | undefined,
    readonly latestVersion: number | undefined,
    readonly diff: unknown,
  ) {
    super(`项目版本冲突：本地基准 v${baseVersion ?? "?"}，服务器最新 v${latestVersion ?? "?"}`);
    this.name = "ProjectVersionConflictError";
  }
}

/** Strict project-document payload for server persistence (strip runtime-only media fields). */
export function toServerProjectDocument(project: Project): { version: string; project: Record<string, unknown> } {
  const snapshot = editSnapshot(project);
  const mediaLibrary = {
    ...snapshot.mediaLibrary,
    items: snapshot.mediaLibrary.items.map((item) => ({
      ...item,
      blob: null,
      fileHandle: null,
      waveformData: null,
      thumbnailUrl: item.thumbnailUrl?.startsWith("blob:") ? null : item.thumbnailUrl,
      filmstripThumbnails: undefined,
    })),
  };
  const serialized = JSON.parse(JSON.stringify({ ...snapshot, mediaLibrary })) as Record<string, unknown>;
  return {
    version: PROJECT_DOCUMENT_VERSION,
    project: {
      id: project.id,
      createdAt: project.createdAt,
      modifiedAt: project.modifiedAt,
      ...serialized,
    },
  };
}

export interface EditingSessionOptions {
  signal?: AbortSignal;
  /** Server project version used for optimistic-lock saves (P1-1-2). */
  baseVersion?: number;
  /** When true, committing persists the draft before applying it locally (optimistic lock). */
  serverSync?: boolean;
}

/** Engine actions run on an isolated draft. Exactly one snapshot enters UI history. */
export class EditingSession implements EditingHost {
  private draft!: Project;
  private revision = "";
  private original!: Project;
  private executor = new ActionExecutor();
  private hasChanges = false;
  private exportRequested = false;
  private portable = false;
  private readonly signal?: AbortSignal;
  readonly baseVersion?: number;
  private serverVersion?: number;
  private readonly serverSync: boolean;
  committed = false;
  constructor(signalOrOptions?: AbortSignal | EditingSessionOptions) {
    if (signalOrOptions && typeof signalOrOptions === "object" && ("signal" in signalOrOptions || "baseVersion" in signalOrOptions || "serverSync" in signalOrOptions)) {
      const options = signalOrOptions as EditingSessionOptions;
      this.signal = options.signal;
      this.baseVersion = options.baseVersion;
      this.serverVersion = options.baseVersion;
      this.serverSync = options.serverSync === true;
    } else {
      this.signal = signalOrOptions as AbortSignal | undefined;
      this.serverSync = false;
    }
  }
  requireOpenProject(): void { if (!useProjectStore.getState().hasOpenProject) throw new Error("请先打开项目"); }
  getProject(): Project { this.requireOpenProject(); return this.draft; }
  capabilities() { return CAPABILITY_MANIFEST; }
  beginTransaction(): TxnHandle {
    this.requireOpenProject();
    this.original = useProjectStore.getState().getFullProject();
    this.revision = projectRevision(this.original);
    this.draft = { ...this.original, ...cloneEditSnapshot(editSnapshot(this.original)) };
    try { createPortableEdit(this.draft); this.portable = true; } catch { this.portable = false; }
    return { id: crypto.randomUUID(), ...(this.baseVersion !== undefined ? { baseVersion: this.baseVersion } : {}) } as TxnHandle;
  }
  async applyAction(action: Action) {
    if (this.signal?.aborted) throw new Error("编辑已取消");
    const result = await this.executor.execute(action, this.draft);
    if (result.success) {
      if (this.portable) createPortableEdit(this.draft);
      this.hasChanges = true;
    }
    return result;
  }
  /**
   * Save the current project document to the server with optimistic lock.
   * Throws ProjectVersionConflictError (latestVersion + diff) on 409.
   */
  async saveToServer(options: { baseVersion?: number; source?: string; title?: string } = {}): Promise<ServerProjectSaveResult> {
    this.requireOpenProject();
    const project = this.hasChanges && this.draft ? this.draft : useProjectStore.getState().getFullProject();
    const baseVersion = options.baseVersion ?? this.serverVersion;
    const data = toServerProjectDocument(project);
    const title = options.title ?? project.name;
    const payload = {
      title,
      data,
      source: options.source ?? "agent",
      ...(baseVersion !== undefined ? { baseVersion } : {}),
    };
    let result: ServerProjectSaveResult & { error?: string };
    let shouldCreate = false;
    try {
      result = await apiRequest<ServerProjectSaveResult & { error?: string }>(
        `/projects/${encodeURIComponent(project.id)}`,
        { method: "PUT", body: JSON.stringify(payload) },
      );
    } catch (error) {
      if (error instanceof ServerApiError && error.status === 409) {
        const details = (error.details ?? {}) as { latestVersion?: number; baseVersion?: number; diff?: unknown };
        throw new ProjectVersionConflictError(details.baseVersion ?? baseVersion, details.latestVersion, details.diff);
      }
      if (error instanceof ServerApiError && error.status === 404) {
        shouldCreate = true;
        result = { id: project.id, title, error: "not_found" };
      } else {
        throw error;
      }
    }
    if (shouldCreate || result.error === "not_found") {
      result = await apiRequest<ServerProjectSaveResult>(
        "/projects",
        { method: "POST", body: JSON.stringify({ id: project.id, title, data, source: options.source ?? "agent" }) },
      );
    }
    if (result.version !== undefined) this.serverVersion = result.version;
    else if (baseVersion !== undefined) this.serverVersion = baseVersion + 1;
    return result;
  }

  async commitTransaction(_handle: TxnHandle, label: string): Promise<void> {
    if (this.signal?.aborted) throw new Error("编辑已取消");
    if (projectRevision(useProjectStore.getState().getFullProject()) !== this.revision) throw new Error("AI 工作期间项目发生了更改。未应用任何 AI 修改，请重试。");
    if (this.hasChanges) {
      // Optimistic lock: persist to server before publishing locally so conflicts leave the editor untouched.
      if (this.serverSync) await this.saveToServer({ baseVersion: this.serverVersion, source: "agent" });
      const store = useProjectStore.getState();
      store.beginHistoryGroup(label);
      try {
        const result = await store.executeAction({ type: "project/applyEditSnapshot", id: crypto.randomUUID(), timestamp: Date.now(), params: { snapshot: cloneEditSnapshot(editSnapshot(this.draft)) } });
        if (!result.success) throw new Error(result.error?.message ?? "无法应用编辑");
        this.committed = true;
      } finally { store.endHistoryGroup(); }
    }
    if (this.exportRequested) useUIStore.getState().openModal("export");
  }
  async rollbackTransaction(): Promise<void> { this.hasChanges = false; this.exportRequested = false; }
  async runJob() { return { ok: false, error: "该任务在本地 AI 工作区中不可用" }; }
  requestExport(): void { this.exportRequested = true; }
  replaceDraft(project: Project): void { this.draft = project; this.hasChanges = true; }
  async relinkMedia(mediaId: string, file: File): Promise<void> {
    const old = this.draft.mediaLibrary.items.find((m) => m.id === mediaId);
    if (!old) throw new Error("缺少媒体引用");
    if (!getMediaBridge().isInitialized()) await initializeMediaBridge();
    const result = await getMediaBridge().importFile(file, true);
    if (!result.success || !result.media) throw new Error(result.error ?? "无法解码媒体");
    const decoded = result.media;
    const type = decoded.metadata.hasVideo ? "video" : decoded.metadata.hasAudio ? "audio" : "image";
    if (type !== old.type) throw new Error("请选择相同的已解码媒体类型");
    const asset = { ...old, name: file.name, blob: file, fileHandle: null, isPlaceholder: false, sourceFile: { name: file.name, size: file.size, lastModified: file.lastModified }, metadata: { duration: decoded.metadata.duration ?? 0, width: decoded.metadata.width ?? 0, height: decoded.metadata.height ?? 0, frameRate: decoded.metadata.frameRate ?? 0, codec: decoded.metadata.codec ?? "", sampleRate: decoded.metadata.sampleRate ?? 0, channels: decoded.metadata.channels ?? 0, fileSize: file.size }, thumbnailUrl: decoded.thumbnails?.[0]?.dataUrl ?? null, waveformData: decoded.waveformData?.peaks ?? null };
    const project = { ...this.draft, mediaLibrary: { items: this.draft.mediaLibrary.items.map((m) => m.id === mediaId ? asset : m) } };
    createPortableEdit(project); // Check actual decoded source ranges before publishing.
    this.replaceDraft(project);
  }
  async createTextOverlay(options: TextOverlayOptions) {
    let trackId = options.trackId ?? this.draft.timeline.tracks.find((t) => t.type === "text")?.id;
    if (!trackId) {
      const result = await this.applyAction({ type: "track/add", id: crypto.randomUUID(), timestamp: Date.now(), params: { trackType: "text", position: 0 } });
      if (!result.success) throw new Error(result.error?.message);
      trackId = this.draft.timeline.tracks.find((t) => t.type === "text")!.id;
    }
    if (this.draft.timeline.tracks.find((t) => t.id === trackId)?.locked) throw new Error("文本轨道已锁定");
    const clip = new TitleEngine().createTextClip({ trackId, text: options.text, startTime: options.startSec, duration: options.durationSec, style: options.style });
    const result = await this.applyAction({ type: "text/create", id: crypto.randomUUID(), timestamp: Date.now(), params: { clip } });
    if (!result.success) throw new Error(result.error?.message);
    return { id: clip.id, trackId };
  }
  async updateTextOverlay(id: string, options: UpdateTextOverlayOptions) {
    const clip = this.draft.textClips?.find((c) => c.id === id);
    if (!clip) throw new Error(`未找到文本元素：${id}`);
    if (this.draft.timeline.tracks.find((t) => t.id === clip.trackId)?.locked) throw new Error("文本轨道已锁定");
    const updates = { ...(options.text !== undefined ? { text: options.text } : {}), ...(options.style ? { style: { ...clip.style, ...options.style } } : {}), ...(options.transform ? { transform: { ...clip.transform, ...options.transform } } : {}) };
    const result = await this.applyAction({ type: "text/update", id: crypto.randomUUID(), timestamp: Date.now(), params: { clipId: id, updates } });
    if (!result.success) throw new Error(result.error?.message);
    return { id, trackId: clip.trackId };
  }
}
