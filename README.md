<div align="center">

# RunReel Video

### 一句话出成片

一个开源的 AI 视频创作平台，支持浏览器与桌面端。<br>
输入一句话，AI 帮你生成脚本、分镜、配音并合成完整视频；你也可以在时间线上精细打磨每一帧。

**[打开编辑器](https://openreel.video)** &nbsp;·&nbsp; **[下载桌面版](https://github.com/Augani/openreel-video/releases/latest)** &nbsp;·&nbsp; **[获取帮助](https://github.com/Augani/openreel-video/issues)**

[![License: MIT](https://img.shields.io/badge/License-MIT-6366F1?style=flat-square)](LICENSE)
[![Desktop releases](https://img.shields.io/github/v/release/Augani/openreel-video?include_prereleases&label=Desktop&style=flat-square&color=6366F1)](https://github.com/Augani/openreel-video/releases/latest)

<a href="https://github.com/sponsors/Augani">
  <img src="https://img.shields.io/badge/Sponsor_me-EA4AAA?style=for-the-badge&amp;logo=githubsponsors&amp;logoColor=white" alt="Sponsor me on GitHub" height="40">
</a>

</div>

---

> **本仓库的本地完整栈**：RunReel Video 编辑器（apps/web）+ NestJS AI 服务端（apps/server：对话/分镜成片/
> 配音/渲染/发布）+ 本地 TTS 服务。启动方式、TTS 选择优先级、环境变量与故障排查见
> **[docs/local-stack.md](docs/local-stack.md)**；接口契约见 **[docs/server-api.md](docs/server-api.md)**。

## Make something worth watching

从快速短视频到长片剪辑，RunReel Video 提供时间线、实时预览和精细控制；更支持一句话描述，AI 自动生成成片。

| What you want to do | What you can use |
| :--- | :--- |
| **Get to the good part** | Trim, split, crop, ripple delete, rearrange clips, and change playback speed. |
| **Build your story** | Stack video, audio, text, and graphics on multiple tracks. Add transitions and animate with keyframes. |
| **Make every word readable** | Create and style captions, import SRT subtitles, and add animated titles. |
| **Make it sound right** | Mix music and dialogue with waveforms, volume controls, fades, EQ, compression, and audio ducking. |
| **Find your look** | Adjust color with wheels, curves, HSL controls, and LUTs. Add effects, masks, and chroma key. |
| **Fit the platform** | Work in landscape, portrait, or square, then choose export resolution, frame rate, and bitrate. |

## Edit with an AI assistant

Connect your own OpenAI, Anthropic, or compatible endpoint to make reversible timeline edits. Model connections and session keys are configured in Settings → AI Editor. See the [AI editing guide](docs/ai-editing.md) for setup, supported tools, and edit-sharing behavior.

## Start editing in minutes

1. **[打开 RunReel Video](https://openreel.video)** 并创建项目。
2. **Import your media** and drag clips onto the timeline.
3. **Shape your edit** with cuts, captions, music, color, and transitions.
4. **Export your video** using a preset or your own settings.

The browser editor needs no installation. For a native app, download a **macOS, Windows, or Linux** build from [Releases](https://github.com/Augani/openreel-video/releases/latest). Desktop builds are currently in **alpha**.

## Keep control of your footage

**Core editing and rendering happen on your device.** You can import, cut, preview, and export local media without uploading it to a server.

- **No export watermark.** Your finished video stays yours.
- **Open source, MIT licensed.** Use it for personal or commercial work, inspect the code, or host your own copy.
- **Save as you work.** Local autosave and undo/redo help you recover edits. Export project files for backups and moving between sessions.
- **Choose when to connect.** Optional AI and connected services use network requests; their data handling depends on the provider and feature you choose.

Browser storage can be cleared by your browser. Keep backups of your project files and original media for work you want to keep.

## Export for the next step

| Destination | Export options |
| :--- | :--- |
| **Social posts, tutorials, and everyday sharing** | MP4 with H.264; landscape, portrait, and square presets. |
| **Web playback** | WebM, with codec availability determined by your browser and device. |
| **High-resolution delivery** | Resolution presets up to 4K, plus custom frame rate and bitrate controls. |
| **Further editing and compositing** | Use desktop for ProRes and exports that need transparency. |

浏览器编解码支持、可用内存和硬件会影响可用设置和导出速度。RunReel Video 会在需要时自动调整不支持的浏览器设置；需要原生导出能力时请使用桌面版。

## A little help from AI, if you want it

Describe an edit in the **AI Editor** panel: trim a clip, add a title, adjust a transform, or build a sequence through chat. Connect your own OpenAI, Anthropic, or compatible endpoint.

AI is optional and provider usage may cost money. See the [AI Editor setup guide](docs/AGENT-GUIDE.md#bring-your-own-key-web--desktop-chat) for configuration, data handling, and approval controls. Desktop also supports [MCP clients](docs/AGENT-GUIDE.md), so external assistants can work with your project.

## Choose your setup

| | Browser | Desktop |
| :--- | :--- | :--- |
| **Get started** | [Open the web editor](https://openreel.video) | [Download a release](https://github.com/Augani/openreel-video/releases/latest) |
| **Install** | No installation | macOS, Windows, or Linux |
| **Editing** | Timeline, captions, audio, color, effects, and keyframes | The editor with native desktop integrations |
| **Export** | Browser-supported codecs and settings | Native FFmpeg export, including ProRes/alpha workflows |
| **AI connection** | Bring your own provider or compatible endpoint | Provider connections plus external MCP clients |

Use an up-to-date browser. Chrome or Edge is a good starting point; codec and GPU support vary across browsers and operating systems. Larger projects and 4K footage benefit from more memory and a capable GPU.

---

## Run it locally

Install [Node.js](https://nodejs.org/) and the pnpm version declared in [`package.json`](package.json), then:

```bash
git clone https://github.com/Augani/openreel-video.git
cd openreel-video
pnpm install
pnpm dev
```

Open the local URL printed by Vite, usually `http://localhost:5173`.

```bash
# Build and preview the browser app
pnpm build
pnpm preview

# Check your changes
pnpm typecheck
pnpm test
pnpm lint
```

<details>
<summary><strong>Inside the project</strong></summary>

<br>

| Path | Purpose |
| :--- | :--- |
| [`apps/web`](apps/web) | Browser editor and shared desktop interface |
| [`apps/desktop`](apps/desktop) | Desktop app, native integrations, and packaging |
| [`packages/core`](packages/core) | Timeline, media, audio, rendering, and export engines |
| [`packages/ui`](packages/ui) | Shared interface components |
| [`packages/agent`](packages/agent) | AI editing tools and routing |

Built with React, TypeScript, Zustand, MediaBunny, WebCodecs, WebGPU, Web Audio, and Three.js.

For desktop packaging, see the [distribution guide](apps/desktop/DISTRIBUTION.md).

</details>

## 技术栈与实现

### 仓库形态
- **Monorepo**：pnpm workspace（`pnpm@11.7.0`，根 Node `>=18`；`apps/server` 要求 Node `>=22.13`）。
- **目录**：`apps/*`（应用）、`packages/*`（共享包）、`services/*`（本地 Python 服务）、`plugins/*`（发布连接器插件）、`infra/*`、`docs/*`。
- **工程工具**：TypeScript（各包版本不完全一致）、Vitest、Playwright（`apps/studio` e2e）、oxlint/eslint、cspell、GitHub Actions（CI / Docker 镜像发布）。

### 前端（Web / Desktop / 其他应用）
- **`apps/web`（浏览器编辑器）**：React 19 + Vite 8 + TypeScript；Zustand 状态管理；应用内路由（welcome/templates/recent/editor/share）；Tailwind CSS v4 + `@openreel/ui`（Radix UI 组件封装）+ Astryx Design（`@astryxdesign/core` / `theme-neutral`）；动效/可视化用 framer-motion、GSAP、Three.js、`@paper-design/shaders-react`；Markdown 渲染（react-markdown/remark-gfm）；可部署到 Cloudflare Pages（Wrangler）。通过 `VITE_OPENREEL_SERVER_URL`（默认 `/api`）调用后端。
- **`apps/desktop`（桌面端）**：Electron 33 + electron-builder + tsup。Renderer 复用 `apps/web` 构建产物（`OPENREEL_DESKTOP=1`）；主进程提供自定义协议/导航守卫/单实例/GPU 缓存迁移/崩溃上报/自动更新/菜单与窗口控制/未保存保护；IPC 以 zod schema 契约化；集成 FFmpeg sidecar（分段导出/拼接）、Aurora 预览与序列渲染、Keychain、媒体探测/转码/代理、Rigging 后端、内置 MCP Server，并暴露 `openreel-mcp` CLI。
- **`apps/studio`**：React 19 + Vite 5 + Tailwind 3 的 Studio 工作台（**冻结**，Motion 创作入口已统一到 Web `#/motion`；保留用于 Playwright e2e 脚本，见 `apps/studio/README.md`）。
- **`apps/image`**：React 19 + Vite 5 + Tailwind 3 的图像编辑器（`@openreel/image-core`、Radix UI、`@imgly/background-removal`）。
- **`apps/cloud`**：Cloudflare Worker + Hono；提供 marketplace/studio/events/crash 与模板 API；绑定 Cloudflare R2（templates/shares/assets/crashes）与 AI binding（`api.openreel.video`）。

### 核心引擎与共享包
- **`packages/core`（`@openreel/core`）**：前后共享的编辑引擎（TypeScript ESM）。覆盖 timeline/media/video/audio/graphics/text/effects/export/playback/storage/editing/animation/analysis/ai 等领域模块。
- **核心技术**：MediaBunny、`@ffmpeg/ffmpeg`（wasm）、WebCodecs / WebGPU / Web Audio（浏览器能力）、Three.js、GSAP、ONNX Runtime Web、Mediapipe、`polygon-clipping`、immer、idb-keyval；WASM 子模块（fft/wav/beat-detection）用 AssemblyScript 构建。
- **共享包**：`ui`（Radix + CVA + tailwind-merge 组件库）、`agent`（AI 编辑 agent）、`creation-schema`（创作协议）、`image-core`、`fxpkg`、`plugin-sdk`（共享协议/DTO）、`comfyui-mcp`。（原 `agent-runner` 与 `creation-bindings`/`creation-agent`/`creation-core` 已于 Phase 4 删除。）

### 后端（`apps/server`，NestJS）
- **框架**：NestJS 11（Express 平台）+ TypeScript（CommonJS 构建），`ts-node` 开发；`class-validator`/`class-transformer`、`multer`、`rxjs`、`dotenv`。
- **数据/存储**：PostgreSQL（`DATABASE_URL`，docker compose 自带 `postgres` 服务）；媒体文件默认在 `~/.openreel/server`（uploads、jobs 产物）；`/api/files/*` 提供产物与上传文件访问（含 COEP 兼容的 CORS/CORP 处理）。
- **模块**：Settings/Database/Jobs/Registry + Projects/Storage/LLM/Videogen/TTS/Render/Publish/Plugins/Orchestration/Materials/Health/Tasks。
- **LLM/Agent**：LangChain + OpenAI 兼容网关（默认 OpenCode）；支持多账号/多 free 模型路由池、粘滞路由与错误冷却回退；`/api/agent/stream` 以 SSE 输出 Agent 事件。
- **Videogen（成片）**：分镜计划/文章改编/提示词导演 → 角色锚点与关键帧（ComfyUI 优先，云端图像回退）→ 视频生成（ComfyUI I2V/FLF2V，Wan/LTX 工作流）→ FFmpeg 合成；支持连续性圣经、末帧衔接、质量自检（ffprobe + freeze/black detect + 可选视觉 LLM）。
- **TTS**：适配器化（默认 indexTTS2，本地；含 mock 等兜底/扩展）；长文分段、质检、缓存、分段账本与后台任务续跑。
- **渲染队列**：FFmpeg/ffprobe 转码与拼装、字幕烧录（drawtext/libass 降级）、SSE 进度。
- **发布/插件**：插件化发布连接器（YouTube/TikTok/X/B站/抖音/小红书等）；凭据以 `OPENREEL_SECRET` AES-256-GCM 加密入库；插件可启停/重载。

### 本地 AI/媒体服务与部署
- **`services/indextts2`**：Python FastAPI + Docker 本地 TTS（`:8787`，`/health`、`/synthesize`），支持情绪/参考音频克隆。
- **`services/motion`**：Python + OpenCV 2.5D 视差运镜（供静态图生成动态镜头）。
- **编排**：`docker-compose.yml` 提供 `web(nginx) + server + indextts2`（可选 `comfyui` profile）；另有 Intel Mac / prod 变体与镜像发布工作流。FFmpeg/ffprobe 为服务端必需依赖。

### 端到端实现流（简版）
1. **本地编辑**：Web/Desktop 前端基于 `@openreel/core` 在浏览器内完成时间线编辑、预览与导出（WebCodecs/WebGPU/Web Audio/FFmpeg wasm/MediaBunny），状态由 Zustand + 本地存储/恢复管理。
2. **桌面增强**：同一 Web UI 在 Electron 中运行，导出与媒体能力通过 IPC 调用原生 FFmpeg/系统能力；并可通过 MCP 暴露给外部 Agent。
3. **AI 生成链路**：前端调用 NestJS `/api`（SSE Agent、分镜成片、TTS、渲染、发布）；服务端编排 LLM + ComfyUI/indexTTS2 + FFmpeg 产出素材/成片，落盘到数据目录并回传前端。
4. **发布**：服务端通过插件连接器发布到第三方平台，并跟踪发布记录与状态。

## Help shape RunReel Video

**Found a bug?** [Open an issue](https://github.com/Augani/openreel-video/issues/new) with what you tried, what happened, your browser or desktop version, and steps to reproduce it.

**Want to contribute?** Start with the [contributing guide](CONTRIBUTING.md). Fixes, documentation, accessibility improvements, and reproducible test cases all help.

**Want to support development?** [Sponsor Augustus on GitHub](https://github.com/sponsors/Augani) to support continued work on RunReel Video.

---

<div align="center">

Made by [Augustus Otu](https://github.com/Augani) and [contributors](https://github.com/Augani/openreel-video/graphs/contributors).<br>
[MIT License](LICENSE) &nbsp;·&nbsp; [Updates on X](https://x.com/python_xi) &nbsp;·&nbsp; [Sponsor](https://github.com/sponsors/Augani)

</div>
