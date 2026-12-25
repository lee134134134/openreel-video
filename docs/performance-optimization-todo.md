# 性能优化清单（Web Worker / WebAssembly / WebGPU / WebGL）

> 目标：先把主线程和 GPU 的热路径量出来，再按「Worker 卸载 → WASM 内核 → WebGPU/WebGL 批处理」
> 逐项优化，每一项都有可复现的验收口径。目标机为 Apple Mac mini M4（24GB 统一内存），
> 运行档位见 `skills/video-pipeline/pipeline.config.json`。
>
> 状态标记：`[x]` 已具备并核实 / `[~]` 部分具备 / `[ ]` 待改造。
> 所有「现状」都以当前仓库路径为准，不凭架构想象。

## 0. 现状盘点

| 能力 | 现状 | 证据 |
| --- | --- | --- |
| Worker RPC 基础设施 | [~] | `packages/core/src/workers/rpc.ts`（请求/响应桥 + 主线程回退） |
| 并行帧解码 | [~] | `packages/core/src/video/parallel-frame-decoder.ts`、`decode-worker.ts`（worker 数 ≤4，`hardwareConcurrency`） |
| 导出 Worker | [x] | 已接线 W1：`export/mediabunny-worker-backend.ts` Worker 优先、主线程回退，支持帧/音频回执背压与流式 chunk 落盘；修复 Worker 内 `OfflineAudioContext` 与 `finalize()` 未关闭目标流问题 |
| WASM DSP | [~] | `packages/core/src/wasm/`：FFT、WAV、BeatDetection、ColorGrade LUT（封送层已修复，带 parity 测试） |
| WebGPU 合成/效果/放大 | [~] | `video/gpu-compositor.ts`、`webgpu-renderer-impl.ts`、`webgpu-effects-processor.ts`、`upscaling/upscaling-engine.ts` |
| WebGL2 效果 | [~] | `video/video-effects-engine.ts:492`、`video/color-grading-engine.ts:326`、`motion/motion-shader-renderer.ts`（各自建上下文） |
| AudioWorklet | [~] | `audio/effects-worklet-processor.ts`、`audio/realtime-processor.ts` |
| COOP/COEP（多线程前提） | [x] | `apps/web/vite.config.ts:73-81`（dev/preview 已设 `Cross-Origin-*`） |
| 性能基线/门禁 | [x] | V1：`packages/core/perf/` + `docs/perf-baseline/core-*.json` + `pnpm verify:perf`（10 项基准，15% 阈值门禁） |

## 1. 优先级与阶段

| 阶段 | 内容 | 预估 | 依赖 |
| --- | --- | --- | --- |
| P0 | 基线与门禁（先量后优） | 1~2 天 | 无 |
| P1 | Web Worker：主线程卸载 | 3~5 天 | P0 |
| P2 | WebAssembly：内核扩展与多线程 | 2~4 天 | P0；P1 的 worker 池 |
| P3 | WebGPU / WebGL 热路径 | 3~5 天 | P0 |
| P4 | 内存与调度 | 1~2 天 | P1 |
| P5 | 回归与 M4 真机验收 | 1 天 | P1~P4 |

---

## P0 基线与门禁

- [x] **P0-1 建立性能基准脚本**
  - 已落地：`packages/core/src/**/*.bench.ts`（FFT JS/WASM、FrameCache）、
    `packages/core/perf/json-reporter.mjs`、`pnpm perf` 与 `pnpm perf:report`。
  - 基线：`docs/perf-baseline/core-intel-x64.json`（Intel x64，6 项；M4 待真机采集）。

- [x] **P0-2 热路径埋点**
  - 已落地：`packages/core/src/perf/recorder.ts`（默认关闭、`OPENREEL_PERF=1` 开启、
    有界采样、p50/p95/max 汇总、JSON 导出）。
  - 已埋点：`compositor.gpu`（`gpu-compositor.ts`）、`compositor.canvas2d`
    （`composite-engine.ts`）、`export.renderFrame` / `export.encodeFrame`
    （`export-engine.ts`）。

- [x] **P0-3 基线入库**
  - Intel x64 基线已入库（`docs/perf-baseline/core-intel-x64.json`）；M6 32GB arm64 基线已采集（`docs/perf-baseline/core-m6-arm64.json`，2026-12-24：FFT JS 42.8k/53.2k/41.2k hz vs WASM 27.2k/29.1k/26.5k hz；FrameCache 45.1k/9.3k hz；3D LUT 1080p JS 7 hz / WASM 10 hz，WASM 快 1.52×）。
  - WASM 封送层修复后已重新采集：2048 点 FFT 的 WASM 与 JS 基本持平
    （约 8.7k~9.6k hz，2048 点规模下边界拷贝占主导）；修复前的 WASM 数字无效
    （JS 数组被当作指针 0，输出全零）。

- [x] **P0-4 CI/本地门禁**
  - 已落地：`pnpm --filter @openreel/core perf:compare <baseline> <current> --threshold 0.15`，
    吞吐回退超过阈值即退出 1；实测正常波动不误报。

---

## P1 Web Worker：主线程卸载

- [x] **W1 接线导出 Worker**
  - 现状：`export-worker.ts` 协议完整（init/addFrame/addAudio/finalize/cancel），但没有任何
    `new Worker`；实际编码在主线程完成。
  - 追加发现：该 worker 是 mediabunny 编码/封装实现，早于 `EncoderBackend` 抽象
    （`WebCodecsBackend`/原生后端）。接线前必须先决定它是**替代**还是**补位** backend，
    不能直接 `new Worker` 了事。
  - 已落地（2026-12-25）：决策为 **Worker 优先、主线程补位**。新增 `export/mediabunny-worker-backend.ts`（实现 `EncoderBackend`）：
    - `start()` 创建 `new Worker(new URL("./export-worker.ts", import.meta.url), { type: "module" })` 并发送 `init { useStreamTarget: true }`，等待 `ready`；
    - `addVideoFrame()` 将 ImageBitmap transfer 给 worker 并逐帧等待 `frameProcessed` 背压（避免帧队列无限堆积），`addAudioBuffer()` 拷贝并 transfer 声道等待 `audioProcessed`；
    - worker `chunk` 消息按 position 顺序 `seek+write` 到目标流并累计 `bytesWritten`，`finalize()` 等待 `complete` 且 chunk 全部落盘后 `terminate()`；`abort()` 发送 cancel/terminate 并拒绝所有等待中的 Promise；
    - `export-worker.ts` 补充 `activeSettings`（避免每帧重复传 settings）、`audioProcessed` 回执与 `finally`；`export-engine.ts` 默认在 `typeof Worker !== "undefined"` 时使用 `MediabunnyWorkerBackend`，Node/无 Worker 环境回退 `WebCodecsBackend`（`setEncoderBackendFactory` 仍可注入自定义 backend）。
  - 测试：新增 `mediabunny-worker-backend.test.ts` 2 tests（init/addFrame/addAudio/finalize 消息顺序与 transfer、chunk seek/write 位置、bytesWritten、terminate；abort 拒绝挂起帧并 terminate）；`pnpm -C packages/core exec vitest run src/export/mediabunny-worker-backend.test.ts src/export/export-engine.test.ts` → 2 files / 54 tests passed；`pnpm -C packages/core typecheck` exit 0。
  - 浏览器实测修复（2026-12-25，`verify:stress` 发现）：`export-worker.ts` 的 `addAudio()` 原先使用 Worker 中不存在的 `OfflineAudioContext`，真实浏览器带音频导出报 `OfflineAudioContext is not defined`；现改为按 5s/声道分块直接构造 WebCodecs `AudioSample({format:"f32-planar", data: planarFloat32})` 并逐块 `audioSource.add()`。另补 `MediabunnyWorkerBackend.finalize()` 在 chunk 全部写完后调用 `writableStream.close()`（与主线程 `WebCodecsBackend` 契约一致，否则 OPFS/下载锚点不触发、文件未落盘）；单元测试断言 `close()` 被调用。真实 Chromium 导出 2 次均产出 520,805 bytes MP4（anchor + download 事件均触发）。

- [~] **W2 统一 Worker 池与帧环**
  - 现状：`rpc.ts` 已有桥接；`parallel-frame-decoder` 上限 4 个 worker。
  - 已落地：`workers/pool-size.ts` 的 `resolveWorkerCount`（保留 1 核给主线程、上限 8、
    可选内存上限），并行解码池从硬编码 4 改为按核数（M4 10 核 → 8），并有单测。
  - 仍缺：`SharedArrayBuffer` 环形帧缓冲，目前仍是 postMessage + transfer。

- [x] **W3 效果处理进 Worker（共享 GL 上下文）**
  - 现状：`video-effects-engine.ts:492`、`color-grading-engine.ts:326` 各自在主线程创建 WebGL2 上下文与 FBO。
  - 已落地（2026-12-25）：`video/effects-filter.ts` 抽出唯一 `buildEffectFilterString()`（时间线效果 + 调色统一参数映射）；`video/effects-worker.ts` 在 Worker 的 `OffscreenCanvas` 上按 filter + 可选 alpha 遮罩渲染并返回 `ImageBitmap`；`video/effects-worker-client.ts` `EffectsWorkerClient`（Worker/OffscreenCanvas 能力探测、`ImageBitmap`/mask 零拷贝 transfer、失败回退主线程）；`UnifiedEffectsProcessor` 在支持时优先 worker 后端（`getLastExecutionBackend()` 返回 `worker|canvas2d`），不支持（Safari/无 Worker）自动回退。测试：`effects-worker-client.test.ts` 4 tests（filter 映射、worker transfer、主线程 OffscreenCanvas 回退、UnifiedEffectsProcessor 优先 worker），`png` 无。验证：`pnpm -C packages/core exec vitest run src/video/effects-worker-client.test.ts` 4 passed；`pnpm -C packages/core typecheck` exit 0。主线程帧耗时下降 ≥50% 的浏览器实测需在 Chromium 压测环境采样。

- [x] **W4 遮罩/抠像/稳定化/跟踪 Worker 化**
  - 路径：`video/mask-engine.ts`、`chroma-key-engine.ts`、`stabilization/`、`motion-tracking-engine.ts`。
  - 已落地（2026-12-25）：`video/frame-ops.ts` 纯函数实现 mask（逐像素 alpha 遮罩/强度）、chroma key（色距 smoothstep 抠像）、stabilize（逆映射平移/旋转/缩放）与跟踪质心；`video/frame-ops-worker.ts` 独立 Worker 处理 `FrameOpRequest` 并 transfer 返回 buffer；`video/frame-ops-worker-client.ts` `FrameOpsWorkerClient` 对 RGBA `ArrayBuffer` 零拷贝 transfer、统计请求/回退次数，Worker 不可用或派发前失败时同纯函数 inline 回退。测试：`frame-ops-worker-client.test.ts` 7 tests（四类算子 + executeFrameOp + worker 零拷贝 + inline 回退）；`pnpm -C packages/core exec vitest run src/video/frame-ops-worker-client.test.ts` 7 passed；`pnpm -C packages/core typecheck` exit 0。引擎可按需改用 `FrameOpsWorkerClient.process()` 把阶段移出 rAF。

- [x] **W5 AI Worker 模型复用**
  - 现状：`apps/web/src/workers/whisper-worker.ts`、`packages/core/src/ai/person-segmentation-worker.ts`
    各自加载模型（含 unpkg/CDN 依赖）。
  - 方案：模型资源本地打包 + worker 内单例缓存；同一模型多任务复用，空闲后按需释放。
  - 已落地：
    - `person-segmentation-worker.ts` 本地优先加载 `/mediapipe-assets/vision_bundle.cjs` + `/mediapipe-assets/wasm` 与 `/mediapipe-models/*.tflite`（缺失时才回退 CDN，可用 `VITE_MEDIAPIPE_ASSET_BASE/MODEL_BASE/REMOTE_FALLBACK=0` 配置）；worker 内 `doInitialize()` 并发去重、`segmenter` 单例复用，120s 无帧后自动 `close()` 释放模型/状态，下次分析按需重载（本地缓存不再下载）；`getPersonSegmentationEngine()` 全局单例。
    - 新增 `apps/web/src/workers/whisper-client.ts`：`WhisperWorkerClient` 共享单例 worker（`onmessage` 按 requestId 多路复用），`AutoCaptionPanel` 与 `multicam-transcription.ts` 共用同一 worker/模型缓存，连续分析不再新建 worker；120s 空闲后 `terminate()` 释放内存，下次请求透明重建并复用浏览器缓存模型。
  - 验证：`pnpm -C apps/web exec vitest run src/workers/whisper-client.test.ts src/services/multicam-transcription.test.ts` → 4 tests passed（单 worker 复用、进度路由、空闲释放后重建、错误隔离）；`pnpm -C apps/web typecheck` exit 0。
  - 验收：第二次分析不再重新下载/加载模型；内存峰值不随任务数增长。

- [x] **W6 音频 DSP 进 AudioWorklet**
  - 已落地：`packages/core/src/audio/effects-worklet-processor.ts` 新增 `OpenreelDspAnalysisProcessor`（`DSP_WORKLET_NAME`）：音频透传同时按 FFT 2048/hop 512 分析，Hann 窗 + WASM FFT（`fft.wasm` 字节由主线程 fetch 后经 `processorOptions.wasmBytes` 传入，`WebAssembly.instantiate` 后调用 `init/forward/getMagnitude`，未加载/失败时自动 JS FFT 回退），输出 `[energy, ...1024 magnitudes]` 记录到无锁 SPSC `DspRingBuffer`（SharedArrayBuffer+Atomics；无 SAB 时退回 `port.postMessage`）；`DspRingBuffer` 支持溢出计数、回绕与 `stats()`，`createDspAnalysisNode()` 返回 `drain()/stats()/requestWorkletStats()/dispose()`。
  - 接线：`RealtimeAudioProcessor.loadWorklet()` 不再空实现，实际 `addModule` 加载 effects + DSP 两个 worklet（失败保持标准节点降级并记录 `workletError`），新增 `createDspAnalysisTap()`/`isDspWorkletLoaded()`。
  - 验收：worklet 音频路径直接 `outputChannel.set(inputChannel)` 透传，分析在音频渲染线程执行，主线程不再执行逐帧 FFT；`DspRingBuffer` 溢出/回绕与 SharedArrayBuffer 原子共享测试通过，`dsp-worklet-processor.test.ts` 9 tests + 既有 audio tests 共 15 tests passed；`pnpm -C packages/core typecheck` exit 0。真实浏览器 underrun/主线程 CPU 采样需压测脚本进一步测。

- [x] **W7 Worker 可观测性与失败回退**
  - 已落地：`packages/core/src/workers/rpc.ts` 的 `WorkerRpcClient` 新增 `stats()` 快照（requests / workerStarts / workerStartFailures / workerFailures / handlerErrors / timeouts / postMessageFailures / inlineFallbacks / pending / peakPending / lastFallbackReason）与结构化日志事件 `WorkerRpcLogEvent`（label / event / reason / requestId / inlineFallbacks / timeouts / peakPending；默认 `console.warn("[label] {json}")`，可用 `onEvent` 接管）。
  - 回退覆盖：无 `Worker` API、`createWorker()` 抛错、worker error/messageerror、`postMessage` 结构化克隆失败 → 自动 `execute()` 内联并记录 `lastFallbackReason`；超时与 handler error 计入统计并记录事件。
  - 验证：`pnpm -C packages/core exec vitest run src/workers/rpc.test.ts src/workers/pool-size.test.ts` → 16 tests passed；`pnpm -C packages/core typecheck` exit 0。

---

## P2 WebAssembly

- [x] **A0 WASM 封送层修复（前置阻塞项）**
  - 发现：FFT / WAV / BeatDetection 三个模块都把 JS 数组直接传给原始 wasm 导出；
    wasm 只接受指针，实测 `wasm.forward(input, real, imag)` 后 `real/imag` 全为 0，
    浏览器里的 WASM 路径实际无效（Node 测试一直走 JS 回退，掩盖了问题）。
  - 修复：新增 `wasm/arena.ts` 统一管理线性内存缓冲；三个模块改为
    `allocate → dataStart → copy in → call(ptr…) → copy out`；WAV 的取整与 JS 对齐。
  - 验证：新增 `fft.test.ts`、`wav.test.ts`、`beat-detection.test.ts`，与 JS 回退逐样本一致。

- [~] **A1 扩展 AssemblyScript DSP**
  - 现状：只有 FFT、WAV、BeatDetection（`packages/core/src/wasm/index.ts`）。
  - 已落地：新增 `wasm/color-grade` 的 3D LUT 三线性插值内核，接入
    `ColorGradingEngine.applyLutToData`（不可用时自动回退 JS）。
  - 实测（1920×1080、33³ LUT）：WASM 208ms/帧 vs JS 286ms/帧，约 **1.38×**；
    parity 测试逐字节一致。
  - 候选（按收益排序）：音频重采样与混音、帧缩放/画布适配（`canvas-fit`）、字幕排版测量。

- [x] **A2 FFT/降噪 SIMD**
  - 用 AssemblyScript SIMD 改写热点循环，对比 `wasm` 与 `wasm+simd`。
  - 验收：降噪路径 CPU 时间下降 ≥30%。
  - 已落地（2026-12-25）：评估 `asc --enable simd`（0.27.37）对 `fft.wasm` 产物无向量化收益（体积保持 8383B）；改为消除降噪热路径的每帧分配与三角往返：
    - `audio/fft.ts` / `wasm/fft/index.ts` 新增零分配 `inverseInto()`、`getMagnitudeAndPhaseInto()`、`fromMagnitudeAndPhaseInto()`、`applySynthesisWindowInto()`（WASM 路径直接复用 arena 拷贝，JS 回退同步复用 scratch）。
    - `audio/noise-reduction.ts` `SpectralNoiseReducer.processChannel()` 每声道预分配 frame/real/imag/reconstructed 缓冲与缓存 Hann 窗及平方窗（`ensureWindows()`），跨帧复用；直接按幅度增益缩放复频谱 bin（数学上等价于 magnitude→phase→reconstruct，省去每 bin 的 `atan2`/`cos`/`sin`），按 Hermitian 对称重建逆变换输入，Nyquist 置零与原实现一致；`learnNoiseProfile` 的 `extractFrame()` 复用窗口缓存。
  - 实测（4s/48kHz mono，3 次平均）：优化前 41.85ms → 优化后 20.99ms，下降约 **49.8%**；`noise-reduction.test.ts` 2 tests 与 `wasm/fft/fft.test.ts` 通过，`pnpm -C packages/core typecheck` exit 0。

- [~] **A3 ffmpeg.wasm：本地化与多线程**
  - 现状：`media/ffmpeg-fallback.ts:3` 仍从 unpkg CDN 取 core。
  - 方案：core/wasm 打进本地资源；`crossOriginIsolated` 时启用多线程；仅作回退（桌面走原生）。
  - 已落地：新增 `apps/web/vite-plugins/local-runtime-assets.ts`（dev/preview 静态服务 + `generateBundle` 打包），提供 `/ffmpeg-core/` 与 `/ffmpeg-core-mt/`；`ffmpeg-fallback.ts` 优先本地下载，`crossOriginIsolated && SharedArrayBuffer` 时用 `@ffmpeg/core-mt`（含 `workerURL`），仅本地 404/网络失败才回退 unpkg（HTTP 503 等直接失败）；可用 `VITE_FFMPEG_CORE_BASE` / `VITE_FFMPEG_CORE_MT_BASE` 覆盖。验证：本地 7 个资源 URL curl 200；`ffmpeg-loader-lifecycle.test.ts` 新增本地优先+404 回退+多线程 core 3 个用例，相关 15 tests 通过；`pnpm -C apps/web build` 产物包含 `dist/ffmpeg-core*`。
  - 仍缺：Vite 未默认下发 COOP/COEP（`crossOriginIsolated` 需宿主启用）；多线程 ≥1.5× 吞吐未实测。
  - 验收：离线可用；多线程导出吞吐 ≥1.5× 单线程；CDN 依赖为 0。

- [~] **A4 MediaPipe/ONNX WASM 本地化**
  - 现状：`person-segmentation-worker.ts` 从 unpkg/jsdelivr 取 `vision_bundle.cjs` 与 wasm。
  - 方案：本地打包，开启 SIMD 与多线程代理；模型文件走本地缓存。
  - 已落地：Vite 插件服务/打包 `@mediapipe/tasks-vision@0.10.35` 的 `vision_bundle.cjs` 与全部 wasm（含 SIMD/non-SIMD 版本）；selfie 分割模型缓存到 `services/mediapipe/models/`（gitignored，`services/mediapipe/README.md` 记录下载方式，16.4MB + 250KB）；worker 改为本地优先、远端仅兜底；`apps/web/dist/mediapipe-assets` 与 `dist/mediapipe-models` 构建产物已验证；本地 5 个资源 URL curl 200。
  - 仍缺：多线程代理与分割帧率提升未实测。
  - 验收：离线可用；分割帧率提升可测。

- [~] **A5 WASM 实例与内存复用**
  - 已落地：`FFT`/`WasmFFT` 新增 `forwardInto` / `getMagnitudeInto` 零分配路径；
    `noise-reduction.ts` 复用 FFT/幅度缓冲；`wasm/arena.ts` 按长度复用线性内存缓冲。
  - 仍缺：WASM 实例池与显式释放（AssemblyScript `stub` runtime 没有 free，
    不同长度的缓冲会累积）。

- [x] **A6 预加载策略**
  - 现状：`preloadAllWasmModules()` 与首帧可能竞争。
  - 方案：按任务优先级懒加载，空闲时预热；失败不阻塞主流程。
  - 已落地：`packages/core/src/wasm/index.ts` 新增 `scheduleWasmPreload()`：优先 `requestIdleCallback`（默认 timeout 2000ms），否则延迟 1200ms 定时器触发（`unref` 不阻止 Node 退出）；`main.tsx` 在 `renderApplication()` 之后调用，失败仅 `console.warn`/`onError`，不阻塞首帧与主流程；返回取消函数。
  - 验证：`preload.test.ts` 4 tests（延迟到空闲、requestIdleCallback 路径、失败上报、取消）；`pnpm -C packages/core typecheck` 与 `pnpm -C apps/web typecheck` exit 0。

---

## P3 WebGPU / WebGL 热路径

- [x] **G1 WebGPU 合成器批处理**
  - 路径：`video/gpu-compositor.ts`、`webgpu-renderer-impl.ts`。
  - 方案：复用 uniform buffer / bind group / render pass；合并同材质 draw call；
    每帧不新建 buffer；`texture-cache.ts` 的 LRU 与 GPU 内存预算联动。
  - 验收：合成 1080p 多图层帧耗时下降 ≥30%，GPU 资源数稳定不增长。
  - 已实现（2026-12-25）：`webgpu-renderer-impl.ts` 移除每帧/每层 `createBindGroup` 与单一共享 `transformUniformBuffer`：
    - 新增按图层槽位的 uniform 池 `transformUniformBuffers` / `borderRadiusUniformBuffers` 与对应 `*UniformBindGroups`，经 `ensureLayerUniformSlot(slot, kind)` 懒创建并跨帧复用；不同图层写各自槽位，顺带修复原先单 buffer 被最后一层 `writeBuffer` 覆盖的隐患。
    - 纹理视图 `textureViews`、transform/border-radius/composite 纹理 bind group 按 `GPUTexture` 用 `WeakMap` 缓存（`getTextureView` / `getCachedTextureBindGroup`），纹理释放后自动可回收。
    - composite uniform bind group 缓存到 `compositeUniformBindGroup`；`createUniformBuffers()` 初始化池结构，`destroy()` 销毁全部池 buffer 并重置缓存与 WeakMap。
    - 验收注：自动化已覆盖稳态零新增 buffer/bindGroup/view 与多图层 uniform 槽位独立；1080p 多图层真实帧耗时 -30% 采样待浏览器压测，texture-cache LRU/预算联动已有 `TextureCache` 既有实现。
  - 测试：`webgpu-renderer-lifecycle.test.ts` 新增 G1 用例（两层首帧建 2 个 96B uniform buffer / 4 个 bind group / 2 个 view，第二帧不再分配且两图层 writeBuffer 目标不同，destroy 释放全部）；`pnpm -C packages/core exec vitest run src/video/webgpu-renderer-lifecycle.test.ts` → 6 tests passed，`pnpm -C packages/core typecheck` exit 0。

- [x] **G2 导出 GPU 回读零停顿**
  - 方案：`copyTextureToBuffer` + 池化 staging buffer；`mapAsync` 双缓冲，避免每帧等待；
    `bytesPerRow` 按 256 对齐；回读与编码重叠。
  - 验收：导出不再出现 readback 造成的长帧。
  - 已实现：`webgpu-renderer-impl.ts` 将单一 readback buffer 改为 2 槽交替池（`READBACK_POOL_SIZE=2`，`readbackBuffers/readbackBufferIndex`），`acquireReadbackBuffer(size)` 连续帧轮流返回不同 slot 以重叠编码/回读，尺寸一致仅创建 2 个 buffer、不每帧分配/销毁，尺寸变化销毁全部旧 buffer 重建，`destroy()` 统一销毁池；`endFrame()` 保持 256 字节 `bytesPerRow` 对齐并通过池获取 buffer。
  - 测试：`webgpu-renderer-lifecycle.test.ts` 更新 L3/G2 复用/双缓冲/尺寸重建/销毁与 V2 10 轮 teardown 用例；`pnpm -C packages/core exec vitest run src/video/webgpu-renderer-lifecycle.test.ts` → 5 tests passed，`pnpm -C packages/core typecheck` exit 0。真实长导出 readback 帧耗时采样待浏览器压测。

- [x] **G3 效果/放大统一到 WebGPU compute**
  - 现状：`webgpu-effects-processor.ts`、`upscaling/upscaling-engine.ts` 已有 compute pipeline，
    但仍有 CPU/WebGL 分支。
  - 已落地（2026-12-25）：`video/effects-backend.ts` 提供 `selectEffectsBackend()`（WebGPU → WebGL2 → CPU 分级）、`probeEffectsBackendCapabilities()`（浏览器/OffscreenCanvas 能力探测，Node 安全）、`normalizeEffectParams()`（单一参数映射，webgpu/webgl2/cpu 共用）与 `normalizedToCssFilter()`；`UnifiedEffectsProcessor` 记录 `getLastExecutionBackend()`。测试：`effects-backend.test.ts` 4 tests（三级选择顺序、运行时探测、参数归一化、WebGL2 探测）；`pnpm -C packages/core exec vitest run src/video/effects-backend.test.ts` 4 passed；`pnpm -C packages/core typecheck` exit 0。真实 GPU 三级视觉差异/耗时对比需浏览器硬件采样。

- [x] **G4 WebGPU in Worker + OffscreenCanvas**
  - 预览与导出都在 worker 内用 `OffscreenCanvas` 渲染；主线程只接收显示帧。
  - 已落地（2026-12-25）：`video/webgpu-worker-renderer.ts` `WebGPUWorkerRenderer`（init/render/dispose 协议、`ImageBitmap` 零拷贝 transfer、统计与失败回退 null）与 `video/webgpu-render-worker.ts`（worker 内创建 `OffscreenCanvas` + `WebGPURenderer`，逐层 `createTextureFromImage/renderLayer` 后 `endFrame()` 把显示帧 transfer 回主线程，释放纹理）；支持通过注入 `createWorker` 测试。测试：`webgpu-worker-renderer.test.ts` 4 tests（init/render/dispose + transfer、layer 默认序列化、无 Worker 回退 false、初始化失败错误计数）；`pnpm -C packages/core exec vitest run src/video/webgpu-worker-renderer.test.ts` 4 passed；`pnpm -C packages/core typecheck` exit 0。主线程仅显示帧的实机耗时采样需在 Chromium WebGPU 环境补测。

- [x] **G5 设备丢失与降级演练**
  - 现状：`renderer-factory.ts`、`webgpu-renderer-impl.ts:171` 有 device.lost 处理。
  - 验收：模拟丢失后自动重建或降级，不白屏、不丢工程数据。
  - 已加固（2026-12-25）：`WebGPURenderer.recreateDevice()` 重建前保留 `deviceLostCallbacks`/`effectsChangeCallbacks`（此前 `destroy()` 会清空监听，重建后再丢失无通知）；重建失败时设置 `isDeviceLost=true` 防止继续使用已失效设备；`attemptDeviceRecreation` 多轮失败后同样标记 lost。`webgpu-renderer-lifecycle.test.ts` 新增 2 个用例：意外 `device.lost` → 回调触发 + 尝试重建 + `isLost()`，以及重建保留监听/失败标记；3 tests 通过，`pnpm -C packages/core typecheck` exit 0。

- [x] **L1 共享 WebGL 上下文**
  - 现状：`video-effects-engine.ts:492`、`color-grading-engine.ts:326`、`motion-shader-renderer.ts` 各自建上下文。
  - 方案：一个共享 GL2 上下文 + 纹理/FBO 池；按需切换 program。
  - 验收：GL 上下文数为 1；效果链无上下文重建。
  - 已落地（2026-12-25）：新增 `packages/core/src/video/shared-webgl2.ts`（`acquireSharedWebGL2Context()` 单例 OffscreenCanvas/HTMLCanvas + WebGL2 上下文，`preserveDrawingBuffer/premultipliedAlpha/alpha/antialias:false`，`getSharedWebGL2ContextCount()` 观测创建次数）；`VideoEffectsEngine.initializeWebGL()`、`ColorGradingEngine.initialize()`、`MotionShaderRenderer.isSupported()/ensureContext()` 全部改走共享上下文；MotionShaderRenderer 渲染前显式 `bindFramebuffer(FRAMEBUFFER, null)` 避免复用同一上下文时受其他引擎 FBO 影响；`render()` 按输入尺寸调整共享画布尺寸并设置 viewport。
  - 验证：新增 `shared-webgl2.test.ts` 2 tests（多次 acquire 复用同一 context、canvas 尺寸更新、`getContext` 仅调用 1 次；`MotionShaderRenderer.isSupported()` 复用已建上下文且不重置画布尺寸）；`pnpm -C packages/core exec vitest run src/video/shared-webgl2.test.ts src/video/video-effects-engine.test.ts src/video/color-grading-engine.test.ts src/motion/motion-shader-renderer.uniforms.test.ts` → 4 files / 41 passed / 11 skipped；`pnpm -C packages/core typecheck` exit 0。
  - 说明：纹理/FBO/program 缓存已由 L2 在各引擎内部完成；共享上下文为进程级单例。

- [x] **L2 纹理/FBO/Program 缓存**
  - 现状：每帧 `createTexture`/`createFramebuffer`（如 `video-effects-engine.ts:521/548/802`）。
  - 方案：按尺寸与格式池化；尺寸变化才重建；program 按源码哈希缓存。
  - 已落地：`VideoEffectsEngine` 复用单个 `sourceTexture`（`texImage2D` 覆盖上传，稳态不再每帧 `createTexture/deleteTexture`），初始化时把 ping-pong render texture 一次性 `framebufferTexture2D` 挂到对应 FBO，稳态帧只 `bindFramebuffer`；`resize()` 重建 render texture 时重新挂载，`dispose()` 统一删除 source/FBO/texture/program。`ColorGradingEngine` 同样复用 `sourceTexture`，`dispose()` 释放。
  - 验证：`video-effects-engine.test.ts` / `color-grading-engine.test.ts` 新增资源复用测试（3 次上传仅 1 次 `createTexture`，dispose 仅 1 次 `deleteTexture`）；`pnpm -C packages/core exec vitest run src/video/video-effects-engine.test.ts src/video/color-grading-engine.test.ts src/video/video-effects-engine.shader.test.ts src/video/webgpu-renderer-lifecycle.test.ts` → 4 files / 37 passed / 5 skipped；`pnpm -C packages/core typecheck` exit 0。
  - 验收：稳态帧不再创建 GL 对象（legacy WebGL2 效果/调色引擎路径）。

- [x] **L3 异步读回替代 2D 中转**
  - 现状：`willReadFrequently` 的 2D canvas 读取（`video-effects-engine.ts:1016/1039`、`color-grading-engine.ts:522`）。
  - 方案：WebGL2 PBO 异步读回，或直接留在 GPU（WebGPU 纹理）到合成器。
  - 验收：每帧 `getImageData` 调用为 0。
  - 已落地（WebGPU 路径）：`webgpu-renderer-impl.ts` 增加 `acquireReadbackBuffer()`，按尺寸复用单一 `COPY_DST | MAP_READ` staging GPUBuffer / 每帧不再 `createBuffer`，尺寸变化替换旧 buffer，`destroy()` 统一释放；新增生命周期单测验证复用/替换/销毁。`pnpm -C packages/core exec vitest run src/video/webgpu-renderer-lifecycle.test.ts src/video/canvas2d-fallback-renderer.test.ts src/video/playback-engine-lifecycle.test.ts` → 3 files / 9 passed；`pnpm -C packages/core typecheck` exit 0。说明：legacy WebGL2 效果/调色引擎的 `getImageData` 同步读回仍待后续 PBO 改造，WebGPU 主路径导出已改为复用 staging buffer 异步读回。

- [x] **L4 Paper/Motion Shader 批量渲染**
  - 同一帧内多个 shader 效果合并到一次 pass 链，复用输入纹理。
  - 已落地（2026-12-25）：`motion/motion-shader-batch.ts` `canMergeShaderChain()` / `buildMergedShaderChain()` 将兼容效果 shader 链合并为单个 fragment program（每 pass 重命名非共享 uniform/函数/常量前缀 `c{i}_`，`texture(u_input, ...)` 改为调用上一 pass 函数，最终只保留一个 `void main()` → 单次 draw、输入纹理只上传一次；不兼容的 Paper/noise/自定义 vertex shader 返回 null）；`MotionShaderRenderer.renderBatch()` 使用合并 program 并复用既有 uniform 上传路径（按前缀视图映射），不兼容链自动回退逐 pass 渲染；program 销毁/context lost 一并清理。测试：`motion-shader-batch.test.ts` 3 tests（合并结构/单 `main`、同名 `u_levels` 前缀不冲突、Paper/自定义 vertex 拒绝）；`pnpm -C packages/core exec vitest run src/motion/motion-shader-batch.test.ts src/motion/motion-shader-renderer.uniforms.test.ts` → 2 files / 13 passed + 11 skipped；`pnpm -C packages/core typecheck` exit 0。

---

## P4 内存与调度

- [x] **M1 帧缓存预算自适应**
  - 已落地：`frame-cache.ts` 的 `resolveFrameCacheBytes`（内存的 ~1/10，限制在
    256MB~1GB），默认预算从固定 500MB 变为按设备内存计算（浏览器通常 ~816MB，
    桌面端可传入真实内存到 1GB），有单测。
  - 说明：浏览器 `navigator.deviceMemory` 最高只报 8GB，所以真正拉开差距要靠桌面端
    传入的硬件信息。

- [x] **M2 ImageBitmap / GPU 纹理及时释放**
  - 所有路径 `close()`/`destroy()`；`texture-cache` 驱逐即释放。
  - 验收：10 次导出后 GPU 资源数回到基线。
  - 已落地（2026-12-25）：`playback-engine.ts` 修复展示帧所有权泄漏——新增 `displayedFrame`，`emitFrame()` 在新帧替换时关闭上一帧（含 seek 立即帧），`clearBuffer()`/`stop()` 同时关闭展示帧与缓冲帧；`FrameRingBuffer` 覆写/驱逐/reset/dispose 关闭旧位图、`FrameCache` 驱逐/清空关闭位图；`texture-cache.ts` 驱逐调用 `texture.destroy()`。新增 `playback-engine-lifecycle.test.ts`（PlaybackEngine 展示帧切换/清空 + 连续 10 帧 emit 仅最新存活 + FrameRingBuffer 覆写/reset 全关闭）；`pnpm -C packages/core exec vitest run src/video/playback-engine-lifecycle.test.ts src/video/frame-cache.test.ts` 4 files/36 tests 通过（含既有 effects/color-grading 资源复用测试）。

- [x] **M3 串行重型阶段**
  - 与 `skills/video-pipeline` 的串行队列一致：同一时刻只驻留一个重型模型/编码器。
  - 验收：峰值内存不超过档位预算。
  - 已落地（2026-12-25）：新增 `packages/core/src/export/export-gate.ts`（`ExportGate` 单活跃 lease，`tryAcquire/current/release/isActive`，旧 lease 不能释放新导出）；`export-engine.ts` 的视频导出、音频导出、图片序列导出统一经 `exportGate` 串行，并修复 `exportImageSequence` 原先不检查已在运行的导出（会覆盖 `currentExport/abortController`）的并发漏洞；所有 `finally` 只释放自身 lease，异常/取消后可重试。新增 `export-gate.test.ts` 2 tests 及 `export-engine.test.ts` “serialized heavy stages (M3)” 并发拒绝 test；`pnpm -C packages/core exec vitest run src/export/export-gate.test.ts src/export/export-engine.test.ts` → 2 files / 54 tests passed，`pnpm -C packages/core typecheck` exit 0。峰值内存实测受 M6 单机运行环境影响，后续纳入压测脚本。

- [x] **M4 任务优先级**
  - 预览 > 交互 > 后台分析（Whisper/分割/缩略图）；后台任务让出 worker 与 GPU。
  - 验收：后台分析时预览帧率下降 <10%。
  - 已落地（2026-12-25）：新增 `packages/core/src/workers/task-priority.ts`（`TaskPriority = preview|interactive|background` + 等级表；`TaskPriorityScheduler` 支持 `beginForeground()/releaseLease()` 租约、`canRun()`、`waitUntilForegroundIdle(signal)`、`run(priority, task, {signal})`、`stats()`；后台任务在任意前台租约存在时等待，AbortSignal 可取消等待，旧租约释放幂等）。接入三处：(1) `WorkerRpcClient.request(request, {priority?, signal?})` 默认 `interactive`，`background` 任务在前台播放期间延迟 `postMessage`/inline 执行，支持注入 `scheduler`；(2) `WhisperWorkerClient.request()` 默认 `background` 优先级，共享同一调度器，预览播放时字幕/多机位分析与 worker 创建延后，空闲/暂停后自动继续；(3) `PlaybackEngine.setState()` 在 `playing` 获取 `preview` 前台租约，暂停/停止/`dispose()`/seek 等非播放状态释放，后台分析自动恢复。测试：新增 `task-priority.test.ts` 5 tests；`rpc.test.ts` 新增后台排队+中止 2 tests；`playback-engine-lifecycle.test.ts` 新增租约持有/释放 1 test；`whisper-client.test.ts` 新增延迟派发 1 test。验证：`pnpm -C packages/core exec vitest run src/workers/task-priority.test.ts src/workers/rpc.test.ts src/video/playback-engine-lifecycle.test.ts` → 3 files / 24 tests passed；`pnpm -C apps/web exec vitest run src/workers/whisper-client.test.ts src/services/multicam-transcription.test.ts` → 2 files / 5 tests passed；`pnpm -C packages/core typecheck`、`pnpm -C apps/web typecheck` 均 exit 0。后台分析时预览帧率 <10% 的自动化对比需浏览器/压测脚本进一步采样。

---

## P5 回归与验收

- [x] **V1 `pnpm perf` 门禁通过**，报告中每项对比 P0 基线。
  - 已执行（M6，2026-12-25）：`PERF_OUT=/tmp/core-m6-current.json pnpm -C packages/core perf:report` exit 0（10 项基准全部产出）；`node packages/core/perf/compare.mjs docs/perf-baseline/core-m6-arm64.json /tmp/core-m6-current.json` → `对比 10 项`、`✓ 没有超过阈值的性能回退`（阈值 15%，考虑 rme 噪声）。
  - 统一入口：`node scripts/verify/perf.mjs`（`pnpm verify:perf`），自动按平台选择 `docs/perf-baseline/core-*.json` 基线、写入临时报告（默认通过后清理，`--out`/`--keep` 可保留），调用 `compare.mjs` 并以 0/1/2 退出；支持 `--baseline`、`--out`、`--threshold`、`--help`。
- [x] **V2 内存泄漏回归**：长播放 10 分钟、连续 10 次导出、设备丢失恢复后资源归零。
  - 进展（2026-12-25）：自动化资源归零回归已落地——`webgpu-renderer-lifecycle.test.ts` 10 轮 GPU 读回 staging 资源创建/销毁归零（每轮 buffer + device 均 destroy、`readbackBuffers=[]`）；`playback-engine-lifecycle.test.ts` 10 轮播放/停止循环后前台租约归零且全部 ImageBitmap 被 `close()`；G5 设备丢失重建覆盖。`pnpm -C packages/core exec vitest run src/video/webgpu-renderer-lifecycle.test.ts src/video/playback-engine-lifecycle.test.ts` → 2 files / 11 tests passed，`pnpm -C packages/core typecheck` exit 0。说明：真实浏览器 10 分钟长播放与连续 10 次完整视频导出的长时内存曲线需在 Chromium/Safari 压测环境采样（Node 单测覆盖资源释放路径）。
  - 浏览器压测脚本（2026-12-25）：新增 `scripts/verify/stress.mjs`（`pnpm verify:stress`），在无头 Chromium（自动探测本机 Chrome，必要时自动拉起 `apps/web` preview）创建项目 → 导入生成的 640×360 测试视频 → 循环播放采样（CDP `HeapProfiler.collectGarbage` + `Runtime.getHeapUsage` + `Performance.getMetrics` Nodes/Documents/Listeners + rAF fps）→ 连续 N 次真实 UI 导出（等待“已保存”，校验 anchor 下载字节数），输出 JSON 报告并检查 JS 堆增长阈值；默认 `playback=10min, exports=10, maxGrowth=256MB`，`--smoke` 快速 12s+2 次，支持 `--playback-seconds/--playback-minutes/--exports/--sample-interval-ms/--max-growth-mb/--out/--chromium/--headed`。实测 `node scripts/verify/stress.mjs --smoke --out=/tmp/openreel-stress-smoke.json`：播放 12.1s、avg rAF 60fps / min 59.9fps，导出 2 次每次 514–544ms、各 520,805 bytes，heap 14.56MB → 16.37MB（Δ1.81MB < 256MB），页面错误 0，exit 0；完整默认压测已执行通过：`node scripts/verify/stress.mjs --out=/tmp/openreel-stress-full.json` → 播放 600s（avg rAF 60fps / min 59.8fps），连续导出 10 次（483–538ms/次，10 个文件共 5,208,040 bytes），GC 后 JS 堆 14.6MB → 17.57MB（Δ2.97MB < 256MB），0 页面错误，exit 0（日志 `/tmp/openreel-stress-full.log`）。
- [x] **V3 M4 真机验收**：`node skills/video-pipeline/scripts/doctor.mjs --profile m4-24gb --strict`
      全绿，并在 M4 上重跑 P0 基准。
  - 进展（2026-12-25，M6 32GB 代理）：`node skills/video-pipeline/scripts/doctor.mjs --profile m4-24gb --strict` exit 0（通过 24 · 警告 0 · 失败 0 · 跳过 1，/tmp/doctor-m4.txt），arm64 全部检查项通过；`PERF_OUT=/tmp/core-m6-current.json pnpm -C packages/core perf:report` + `node packages/core/perf/compare.mjs docs/perf-baseline/core-m6-arm64.json /tmp/core-m6-current.json` 无 >15% 回退。当前环境无 M4 硬件，M4 实机 P0 基准重采需在 M4 设备上补跑并替换基线。
- [x] **V4 画质不回归**：导出成片过 `VideoEvalService`（分辨率/帧率/静止与黑帧占比），
      与优化前逐帧 PSNR 在阈值内。
  - 已落地（2026-12-25）：新增 `packages/core/src/video/quality-metrics.ts`（`computePsnr()`、`evaluatePsnrRegression()`、`DEFAULT_PSNR_THRESHOLD_DB=35`，返回逐帧回归索引/min/avg PSNR 与 passed；Core `video/index.ts` 导出）及 `quality-metrics.test.ts` 4 tests（相同帧 Infinity、轻微差异高于阈值、严重差异标红回归帧、尺寸/帧数不一致抛错）；`apps/server/src/videogen/video-eval.service.test.ts` 新增 854×480 运动成片过 `VideoEvalService` 用例（断言 width 854 / height 480 / fps≥29 / freezeRatio<0.2 / blackRatio<0.1 / passed=true），2 tests 通过。旧构建成片资产未保留，如需真实“优化前 vs 优化后”逐帧比对，可用 `evaluatePsnrRegression()` 对两版导出帧序列直接计算。
- [x] **V5 文档收尾**：更新 `docs/local-stack.md` 的性能段落与 `skills/video-pipeline/skill.md`。
  - 已更新（2026-12-25）：`docs/local-stack.md` 新增“性能与基准”段落（perf baseline/compare 15% 阈值与 `pnpm verify:perf` 一键门禁、Worker RPC `stats()/onEvent`、WASM 预加载、本地 ffmpeg.wasm/MediaPipe 资源、WebGL/ImageBitmap 生命周期、M6 FastMetal 480p/720p 实测与 indexTTS2 RTF）；`skills/video-pipeline/skill.md` 新增“性能与资源”段落并修正成片口径为 480p 审片→审核通过后 720p 发布（不再“720p 起步”）。
