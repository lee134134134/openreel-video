# ChatTTS 抽卡音色服务

按 **seed** 固定音色的本地 ChatTTS 服务，为 OpenReel 提供 `男声1` / `女声1` 预设。
ChatTTS 的说话人是从高斯分布里采样的，`torch.manual_seed(seed)` 后同一个 seed
永远得到同一个音色，所以 seed 可以分享、可以“抽卡”。

## 启动

```bash
cd services/chattts
./download-models.sh          # 首次：下载 2Noise/ChatTTS 权重到 models/chattts
docker compose up -d --build  # 监听 127.0.0.1:8788
curl -s http://127.0.0.1:8788/health
```

> 镜像复用了 `openreel-indextts2:local` 的 CPU torch 环境，所以要先构建
> indexTTS2 镜像。

## 接口

- `GET /health` → `{ok, engine:"chattts", voices:[{id,seed,ref?}]}`
- `GET /voices` → 音色预设
- `POST /tts` `{text, voiceId?, seed?, speed?, temperature?, topP?, topK?}` → wav
- `GET /preview/{voiceId}` → 固定示例句的试听 wav（首次生成后缓存）

## 音色预设

`CHATTTS_VOICES="名字=seed,名字=seed"`，默认 `男声1=4444,女声1=2222`。
常用 seed（社区抽卡结果，音色主观，可自行替换）：

| seed | 倾向 |
| --- | --- |
| 1111 | 年轻活泼女声 |
| 2222 | 甜美知性女声（默认女声） |
| 3333 | 成熟播音腔女声 |
| 4444 | 阳光青年男声（默认男声） |
| 6666 | 低沉磁性男声 |
| 8888 | 语速偏快的热情男声 |

## 内存提示

Docker Desktop（本机 8GB 限制）同时加载 indexTTS2 与 ChatTTS 时余量很小；
长期两者并用建议把 Docker 内存提到 10–12GB。
