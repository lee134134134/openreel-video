# indexTTS2 声纹目录（voices）

把 3–10 秒干净人声（单人、无背景音乐、无混响）按 `<voiceId>.wav` 放在这里：

```
services/indextts2/voices/
  reference.wav      # 如需覆盖默认 samples/reference.wav，可省略（默认仍走 samples）
  女声1.wav
  男声2.wav
```

支持的扩展名：`.wav` `.mp3` `.m4a` `.flac` `.ogg`（推荐 24–48 kHz 单声道 WAV）。

## 解析优先级

1. 请求里的 `promptWav`（`/api/tts/synthesize`、`/api/tts/jobs` 传参）
2. `INDEXTTS2_VOICE_MAP`（由服务端 `indextts2.adapter.ts` 映射 `voiceId → 参考音频`）
3. `services/indextts2/voices/<voiceId>.<ext>`（本服务自动查找，`voiceId=default` 除外）
4. `INDEXTTS2_REF_AUDIO` / `INDEXTTS2_PROMPT_WAV`
5. `services/indextts2/samples/reference.wav`（兜底）

## 配置方式

本机开发（Docker，仓库内已把目录挂到容器 `/voices:ro`）：

```bash
# apps/server/.env
INDEXTTS2_VOICE_MAP=女声1=/voices/女声1.wav,男声2=/voices/男声2.wav
```

也可以不设 map，直接放文件后使用 `voiceId: "女声1"`，容器内
`INDEXTTS2_VOICES_DIR=/voices` 会自动发现。

## 自检

- `GET http://127.0.0.1:8787/health` 返回 `"voices": ["女声1", "男声2"]`（未发现时为空数组）。
- 启动日志会打印 `[indextts2] voices dir: ... (N voice(s))`；为空时给出提示。
- 音频文件本身不提交仓库（`.gitignore` 已忽略），只保留本说明与 `.gitkeep`。
