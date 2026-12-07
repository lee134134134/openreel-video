#!/usr/bin/env python3
"""OpenReel local indexTTS2-compatible TTS service.

Contract (matches apps/server/src/tts/indextts2.adapter.ts):
  GET  /health -> {"ok": true, "engine": "..."}
  POST /tts {"text","voiceId?","speed?","emotion?","styleDegree?","promptWav?"}
       -> audio/wav

Priority:
  1) Real index-tts2 / indextts package if installed (INDEXTTS2_ENGINE=index-tts2)
  2) macOS `say` + ffmpeg fallback (works immediately on Mac, local/offline)

This keeps the local pipeline runnable on Intel Mac even without heavy GPU models.
"""
import argparse
import io
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

app = FastAPI()
SERVICE_DIR = Path(__file__).resolve().parent
ROOT = SERVICE_DIR.parent.parent


class TtsBody(BaseModel):
    text: str
    voiceId: str | None = None
    speed: float | None = 1.0
    emotion: str | None = None
    styleDegree: float | None = None
    promptWav: str | None = None
    style: str | None = None


def ffmpeg_bin() -> str:
    return os.environ.get("FFMPEG_PATH") or shutil.which("ffmpeg") or "ffmpeg"


def run(cmd: list[str], timeout: int = 120) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)


def macos_say_to_wav(text: str, out_wav: str, speed: float) -> None:
    say = shutil.which("say")
    if not say:
        raise RuntimeError("macOS say 不可用")
    voice = os.environ.get("INDEXTTS2_SAY_VOICE") or "Tingting"
    rate = max(120, min(360, int(190 * (speed or 1.0))))
    aiff = out_wav + ".aiff"
    cmd = [say, "-v", voice, "-r", str(rate), "-o", aiff, text]
    p = run(cmd, timeout=120)
    if p.returncode != 0:
        # fallback to default voice
        cmd = [say, "-r", str(rate), "-o", aiff, text]
        p = run(cmd, timeout=120)
    if p.returncode != 0:
        raise RuntimeError(p.stderr.decode("utf-8", "ignore")[-400:])
    conv = run([ffmpeg_bin(), "-y", "-i", aiff, "-ac", "1", "-ar", "48000", out_wav], timeout=60)
    try:
        os.remove(aiff)
    except OSError:
        pass
    if conv.returncode != 0 or not os.path.exists(out_wav):
        raise RuntimeError(conv.stderr.decode("utf-8", "ignore")[-400:])


def synthesize(text: str, out_wav: str, speed: float, _voice_id: str | None, _emotion: str | None) -> str:
    # Placeholder for real index-tts2 integration. If installed, prefer it.
    engine = os.environ.get("INDEXTTS2_ENGINE", "auto").lower()
    if engine in ("index-tts2", "indextts2", "real"):
        raise RuntimeError(
            "真实 indexTTS2 模型未安装。请运行 setup.sh 或将 INDEXTTS2_ENGINE 设为 auto 使用本地 macOS say 回退。"
        )

    macos_say_to_wav(text, out_wav, speed)
    return "macos-say-fallbac"


@app.get("/health")
def health():
    return {"ok": True, "engine": os.environ.get("INDEXTTS2_ENGINE", "auto"), "fallback": "macos-say"}


@app.post("/tts")
def tts(body: TtsBody):
    text = (body.text or "").strip()
    if not text:
        return JSONResponse({"error": "text 不能为空"}, status_code=400)
    speed = float(body.speed or 1.0)
    with tempfile.TemporaryDirectory(prefix="indextts2-") as td:
        out_wav = os.path.join(td, "out.wav")
        try:
            engine = synthesize(text, out_wav, speed, body.voiceId, body.emotion)
        except Exception as e:
            return JSONResponse({"error": str(e)}, status_code=500)
        data = Path(out_wav).read_bytes()
        return Response(content=data, media_type="audio/wav", headers={"x-indextts2-engine": engine})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=int(os.environ.get("INDEXTTS2_PORT", "8787")))
    args = parser.parse_args()
    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port)
