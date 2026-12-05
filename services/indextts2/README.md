# indexTTS2 Local Service (OpenReel)

本地 HTTP TTS 服务，适配 `apps/server/src/tts/indextts2.adapter.ts`。

## 接口
- `GET /health`
- `POST /tts` `{ "text": "...", "voiceId?": "...", "speed?": 1.0, "emotion?": "...", "styleDegree?": 1.0, "promptWav?": "..." }` -> `audio/wav`

## 快速启动（Intel Mac 可直接跑通）
```bash
cd services/indextts2
bash setup.sh
.venv/bin/python serve.py --host 127.0.0.1 --port 8787
```

默认使用本地回退链路保证串联可用：
1. 若配置了真实 indexTTS2 引擎则优先使用（预留 `INDEXTTS2_ENGINE`）
2. macOS `say` + ffmpeg（本地离线可用）
3. edge-tts venv 回退（若已安装）

## OpenReel 配置
```bash
# apps/server/.env
INDEXTTS2_URL=http://127.0.0.1:8787
```

启动后，`/api/tts/adapters` 会出现 `indextts2`（服务 ready 或 URL 配置时）。