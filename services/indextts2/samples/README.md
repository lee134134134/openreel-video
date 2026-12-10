# 人声克隆参考样本

`reference.wav` 是一段短而干净的人声样本，用于 indexTTS2 的零样本克隆
（也可用于其他支持参考音频的引擎）。替换成你自己的声音：

1. 录 3–10 秒干净人声（无 BGM、无混响、单人说话），保存为 `reference.wav`
   （16 kHz 以上、单声道或双声道都可）。
2. 服务默认读取本目录的 `reference.wav`；也可以用 `INDEXTTS2_REF_AUDIO`
   指向任意本地路径或 HTTP URL，或在请求里传 `promptWav`。

`reference.wav` 和 `reference.txt` 属于本地样本，已在 `.gitignore` 中忽略，
不会被提交进仓库。
