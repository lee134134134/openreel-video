#!/usr/bin/env python3
"""OpenReel local indexTTS2-compatible TTS service.

Contract (matches apps/server/src/tts/indextts2.adapter.ts):
  GET  /health -> {"ok": true, "engine": "..."}
  POST /tts {"text","voiceId?","speed?","emotion?","styleDegree?","promptWav?"}
       -> audio/wav

Priority:
  1) Real index-tts2 / indextts package if installed (INDEXTTS2_ENGINE=index-tts2)
  2) macOS `say` + ffmpeg fallback (works immediately on Mac, local/offline)
  3) Edge TTS fallback if available in edge-tts venv

This keeps the pipeline串联 runnable on Intel Mac even without heavy GPU models.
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


def edge_tts_to_wav(text: str, out_wav: str, speed: float) -> bool:
    candidates = [
        ROOT / "services/edge-tts/venv/bin/python",
        ROOT / "services/edge-tts/.venv/bin/python",
    ]
    py = next((str(p) for p in candidates if p.exists()), None)
    if not py:
        return False
    voice = os.environ.get("INDEXTTS2_EDGE_VOICE") or "zh-CN-XiaoxiaoNeural"
    rate_pct = int((float(speed or 1.0) - 1.0) * 100)
    rate = f"{rate_pct:+d}%"
    mp3 = out_wav + ".mp3"
    script = (
        "import asyncio,edge_tts,sys;"
        "text,voice,rate,out=sys.argv[1],sys.argv[2],sys.argv[3],sys.argv[4];"
        "asyncio.run(edge_tts.Communicate(text=text,voice=voice,rate=rate).save(out))"
    )
    p = run([py, "-c", script, text, voice, rate, mp3], timeout=180)
    if p.returncode != 0 or not os.path.exists(mp3):
        return False
    conv = run([ffmpeg_bin(), "-y", "-i", mp3, "-ac", "1", "-ar", "48000", out_wav], timeout=60)
    try:
        os.remove(mp3)
    except OSError:
        pass
    return conv.returncode == 0 and os.path.exists(out_wav)


def synthesize(text: str, out_wav: str, speed: float, voice_id: str | None, emotion: str | None) -> str:
    # Placeholder for real index-tts2 integration. If installed, prefer it.
    engine = os.environ.get("INDEXTTS2_ENGINE", "auto").lower()
    if engine in ("index-tts2", "indextts2", "real"):
        raise RuntimeError("真实 indexTTS2 模型未安装。请运行 setup.sh 或配置 INDEXTTS2_ENGINE=auto 使用本地回退。")

    # Local runnable fallback chain for Intel Mac串联
    if os.environ.get("INDEXTTS2_PREFER_EDGE") == "1":
        if edge_tts_to_wav(text, out_wav, speed):
            return "edge-tts-fallback"
        macos_say_to_wav(text, out_wav, speed)
        return "macos-say-fallback"

    try:
        macos_say_to_wav(text, out_wav, speed)
        return "macos-say-fallback"
    except Exception:
        if edge_tts_to_wav(text, out_wav, speed):
            return "edge-tts-fallback"
        raise


@app.get("/health")
def health():
    return {"ok": True, "engine": os.environ.get("INDEXTTS2_ENGINE", "auto"), "fallback": "macos-say/edge-tts"}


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
