# @openreel/comfyui-mcp

ComfyUI 自主编排与环境自愈的 MCP Server（stdio / SSE），零运行时依赖：
Node 22.6+ 直接执行 TypeScript（type stripping），只用内置模块。

## 能力

| 工具 | 说明 |
| --- | --- |
| `comfy_inspect_env` | ComfyUI 可达性、版本、设备、已安装节点、模型目录、GPU 锁状态 |
| `comfy_validate_workflow` | 静态分析 API 格式工作流 → 缺失节点 / 缺失模型 / 参数告警 |
| `comfy_auto_install_deps` | 白名单插件 `git clone` + `pip install -r requirements.txt`；模型镜像下载（断点续传 + SHA256/大小校验）；重启并等待 `/system_stats` |
| `comfy_compose_and_run` | 模板/动态工作流 → 参数注入 + 本地图片音频上传 → GPU 锁 → `/prompt` → 轮询 `/history` → 下载输出，返回绝对路径 |
| `comfy_save_skill_workflow` | 把跑通的工作流 + 适用场景沉淀到 `skills/comfyui-autonomous/workflows` |

## 运行

```bash
# stdio（OpenCode 默认）；Node 22.18+ 可省略 --experimental-strip-types
node --experimental-strip-types packages/comfyui-mcp/src/index.ts

# 也可以用自带启动器（自动判断是否需要该 flag）
node packages/comfyui-mcp/bin/comfyui-mcp.mjs

# SSE / Streamable HTTP（/sse + /message 或 /mcp）
node --experimental-strip-types packages/comfyui-mcp/src/index.ts --sse --port 3920

# 调试
node --experimental-strip-types packages/comfyui-mcp/src/index.ts --list-tools
```

## 目录结构

```
packages/comfyui-mcp/
├── src/
│   ├── index.ts              # CLI：stdio / SSE / --list-tools
│   ├── runtime.ts            # 组装 config + client + MCP core（可被后端复用）
│   ├── config.ts             # 环境变量、ComfyUI 目录探测、.env 加载
│   ├── mcp/
│   │   ├── protocol.ts       # JSON-RPC 2.0 类型与错误码
│   │   ├── server.ts         # initialize / ping / tools.list / tools.call
│   │   ├── stdio.ts          # 换行分隔 JSON-RPC（stdout 只走协议帧）
│   │   └── sse.ts            # 旧版 SSE + Streamable HTTP
│   ├── comfy/
│   │   ├── client.ts         # ComfyUI HTTP API（/object_info /prompt /history /view /upload）
│   │   ├── models.ts         # models/ 目录扫描、类别推断、别名匹配
│   │   ├── validate.ts       # 节点/模型缺失检测算法
│   │   ├── node-registry.ts  # 主流插件映射表 + Manager 注册表转换
│   │   ├── installer.ts      # 白名单 git clone + pip
│   │   ├── downloader.ts     # HF 镜像、重定向逐跳校验、断点续传、SHA256
│   │   ├── restart.ts        # Manager reboot / 自定义命令 / pid+start
│   │   └── templates.ts      # __TOKEN__ 注入、模板加载、技能模板沉淀
│   ├── gpu/lock.ts           # 跨进程 GPU 互斥锁（与 NestJS 后端同一协议）
│   ├── tools/                # 五个 MCP 工具 + 公共参数解析
│   └── util/                 # 日志（stderr）、JSON、子进程
└── test/                     # node:test 用例，无外部依赖
```

## 安全模型

- **插件**：只安装内置/本地注册表登记的仓库；主机必须在
  `COMFYUI_REPO_ALLOW_HOSTS` 内；拒绝 `http://` 与任意脚本路径；
  从不执行插件自带的 `install.py`。
- **模型**：只从 `COMFYUI_DOWNLOAD_ALLOW_HOSTS` 白名单主机下载，
  手动处理重定向并逐跳校验；文件名与目录做路径穿越清洗；
  支持 `HF_ENDPOINT` 镜像与 `HF_TOKEN`（只发给 Hugging Face 主机）。
- **进程**：`spawn` 不经过 shell；唯一例外是用户显式配置的
  `COMFYUI_RESTART_CMD` / `COMFYUI_START_CMD`。
- **并发**：重型任务先拿到 `~/.openreel/gpu-lock/gpu.lock`，
  与 `apps/server` 的 `GpuResourceLockService`、FastMetal、indexTTS2 互斥。

## 复用

`src/runtime.ts` 导出 `validateWorkflow`、`scanModels`、`CustomNodeInstaller`、
`ModelDownloader`、`acquireGpuLock` 等，后端或脚本可以不经过 MCP 直接调用。

## 测试

```bash
pnpm --filter @openreel/comfyui-mcp test
pnpm --filter @openreel/comfyui-mcp typecheck
```
