# 开源优势融合落地 TODO

参考：Pixelle-Video / mdldm-maitian / LiveMix Studio。约束：单模式电影级写实、卡通分身不变；AI 默认 opencode-go free 模型。

## P0 - 立即落地
- [x] P0-1 语义高光切片：Whisper 转写 + 本地音频特征 + LLM 语义评分，前端 Highlight 面板升级
- [x] P0-2 BGM 打通：VideogenPlan bgmRef/bgmVolume 落地到规划/合成/render executor，自动 ducking，AI Studio BGM 选择
- [x] P0-3 生成前 Provider/TTS 检查：AI Studio 确认前展示图像/视频/TTS/BGM/估算，缺失给修复入口；TTS 试听 API/前端入口

## P1 - 发布与任务工程化
- [x] P1-1 发布状态机：draft/scheduled/uploading/awaiting_manual_confirm/published/failed/canceled，审计字段，幂等 key
- [x] P1-2 定时调度与巡检：startTimeISO 真正调度，token/凭据刷新，失败告警，人工确认闸门（国内平台默认）
- [x] P1-3 (MVP) 统一任务中心模型：videogen/render/transcribe/publish 共用任务事件/重试/取消/产物
- [x] P1-4 (MVP) TTS Voice Catalog：统一 voice 元数据（语言/性别/情绪/试听/延迟），设置页试听与筛选

## P2 - 增强能力
- [x] P2-1 (MVP) 参考素材入镜：mediaAssetRef 作为参考图/实拍素材，img2img/img2video 约束，保持电影写实
- [x] P2-2 (scaffold) 发布后指标回填/复盘：可插拔 metrics adapter，发布记录状态巡检
- [x] P2-3 (MVP) 批量变体/单镜头重试/场景 checkpoint 恢复

## P3 - 生态扩展
- [x] P3-1 (MVP) 导出发布包：成片+SRT+封面+标题描述标签
- [~] P3-2 (deferred) 剪映草稿导出插件（可选）

## 验证
- [x] 每项完成后：相关 typecheck/vitest；必要时重启服务端并 smoke test
- [x] 最终：记录变更、风险、未完成项
  - 2026-12-07：server/web/studio/image/desktop typecheck 全过；core 181 files/1409 passed，server 28 files/144 passed，web 213 files/1206 passed（均含跳过项的说明）。
  - 未完成项：P3-2 剪映草稿导出（deferred，见实施说明）；C1/C2/D2 的真机 E2E 验收属于人工步骤。

## 实施说明
- P3-2 剪映草稿导出为生态强绑定能力，已预留导出包接口（publish-pack）；完整剪映草稿插件建议后续独立插件化。
- P2-2 指标回填为 adapter scaffold，接口已就绪。
- P2-1 参考素材当前支持本地图片/视频直接入镜；img2img 风格约束可在 provider 能力完善后扩展。
