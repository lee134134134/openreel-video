# PageShot HTML/JS 页面镜头 Spike 报告（P2-3）

- 生成时间：2026-12-26T13:32:27.494Z
- 机器：Apple M6（12 核，32 GB），darwin/arm64，Node v22.24.0
- 浏览器：Chrome 159.0.8154.113（Playwright `channel: "chrome"`，headless）
- 内容契约：`window.__pageShot.frame(t)`（纯函数求值，实现见 `packages/core/src/creation/pageshot.ts`）

## 基准数据

| 指标 | PageShot + Playwright 逐帧截屏 | FFmpeg 现有渲染路径（合成源） |
|---|---|---|
| 规格 | 1280×720 @ 24fps × 10s = 240 帧 | 1280×720 @ 24fps × 10s = 240 帧 |
| 耗时 | 14779.61 ms（含启动/设页总墙钟 15019.15 ms） | 198.15 ms |
| 吞吐 | 16.24 fps（61.582 ms/帧） | 1211.2 fps |
| 失败率 | 0.00%（0/240） | 0%（成功） |
| 输出 | PNG 截屏累计 39.60 MB（均值 168.9 KB/帧） | H.264 mp4 2.98 MB |
| 内存 | Chrome 进程 RSS 峰值 854.48 MB；JS 堆峰值 2.38 MB | 进程退出后释放（未单独采样） |

- 启动耗时：launch 225.26 ms，setContent 14.29 ms，首帧预热 57.03 ms。
- 确定性验证（t=1s 帧在全片循环后重渲染）：截屏哈希一致 = true，状态一致 = true。
- 速度比（PageShot 截屏 / FFmpeg 合成渲染）：74.6x。
- 失败明细：无。

## 与 frame(t) 确定性契约的兼容性

- `packages/core/src/creation/pageshot.ts` 的 `evaluatePageShot(scene, t)` 是纯函数：只依赖场景与时间，不读取系统时钟/随机数，输出可序列化（`serializePageShotFrame` 按键排序）。`samplePageShotFrameTimes` 以 `i / fps` 采样，避免累计浮点漂移；`installPageShotBridge` 提供 `__pageShot.frame(t)`。
- 单测覆盖：插值/step 保持、越界 clamp、顺序无关、重复调用一致、桥接安装与恢复（`packages/core/src/creation/pageshot.test.ts`）。
- 浏览器逐帧截屏实测中，同一时间点重渲染的截屏与状态哈希一致（见上），说明“按 t 求值 → 截屏”的契约在 Chrome 中可复现。

## 结论（P2-3-2 / P2-3-3）

- PageShot 逐帧截屏耗时约为 FFmpeg 合成渲染的 74.6 倍，且常驻 Chrome 占用内存（峰值 854.48 MB）；不满足“证明收益且不影响主时间线”的接入条件，P2-3-2 不实施接入，不替换 FFmpeg/WebCodecs 主渲染路径。
- 对比口径说明：FFmpeg 基线使用 `testsrc2` 合成源生成并编码 H.264，页面镜头使用 canvas 2D 绘制后每帧 PNG 截屏；两者视觉工作量不同，只用于量级对比（捕获管线 vs 现有原生渲染路径），不等价于 WebCodecs 直接帧输出。
- 本次 spike 不接入主时间线/主渲染路径，不替换 FFmpeg/WebCodecs；后续只有在更轻量的帧输出方案（如页面内 `canvas.toBlob`/WebCodecs 直出）证明收益后，才考虑作为服务端可选创作素材/特效节点。
