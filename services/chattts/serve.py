#!/usr/bin/env python3
"""OpenReel ChatTTS voice service: seed-based "gacha" speaker presets.

Contract (matches apps/server/src/tts/chattts.adapter.ts):
  GET  /health            -> {"ok", "engine": "chattts", "voices": [...]}
  GET  /voices            -> [{"id", "label", "seed"}]
  POST /tts {"text","voiceId?","seed?","speed?","temperature?","topP?","topK?"}
       -> audio/wav (24 kHz mono)
  GET  /preview/{voiceId}  -> audio/wav of a fixed sample sentence (cached)

A ChatTTS speaker is sampled from a Gaussian with torch's RNG, so
`torch.manual_seed(seed)` makes a seed a stable, shareable voice ("抽卡").
Presets come from CHATTTS_VOICES="name=seed,name=seed".

Env:
  CHATTTS_VOICES        voice presets (default 男声1=4444,女声1=2222)
  CHATTTS_HF_HOME       HuggingFace cache for the 2Noise/ChatTTS weights
  CHATTTS_PREVIEW_DIR   where preview wavs are cached
  CHATTTS_PREVIEW_TEXT  sentence spoken by /preview
  HF_ENDPOINT           mirror used for the model download
"""
import os
import threading
import wave
from pathlib import Path

import numpy as np
import torch
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

import ChatTTS

SERVICE_DIR = Path(__file__).resolve().parent
SAMPLE_RATE = 24_000

app = FastAPI()
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


def env(name: str, default: str | None = None) -> str | None:
    value = os.environ.get(f"CHATTTS_{name}")
    return default if value is None or value == "" else value


def voice_presets() -> dict[str, int]:
    presets: dict[str, int] = {}
    for entry in (env("VOICES", "男声1=4444,女声1=2222") or "").split(","):
        name, _, seed = entry.partition("=")
        name, seed = name.strip(), seed.strip()
        if name and seed.lstrip("-").isdigit():
            presets[name] = int(seed)
    return presets


class TtsBody(BaseModel):
    text: str
    voiceId: str | None = None
    seed: int | None = None
    speed: float | None = None
    temperature: float | None = None
    topP: float | None = None
    topK: int | None = None
    refine: bool | None = None


_chat: ChatTTS.Chat | None = None
_chat_lock = threading.Lock()
_speakers: dict[int, str] = {}
_generation_lock = threading.Lock()


def chat() -> ChatTTS.Chat:
    global _chat
    with _chat_lock:
        if _chat is None:
            model = ChatTTS.Chat()
            # local = weights already downloaded under CHATTTS_MODEL_PATH
            # (download-models.sh); huggingface pulls the same files via HF.
            source = (env("SOURCE", "huggingface") or "huggingface").strip().lower()
            ok = model.load(
                source=source,
                custom_path=env("MODEL_PATH"),
                device=torch.device("cpu"),
                compile=False,
            )
            if not ok:
                raise RuntimeError("ChatTTS 模型加载失败（检查 CHATTTS_HF_HOME / HF_ENDPOINT）")
            _chat = model
    return _chat


def speaker(seed: int) -> str:
    """Stable speaker embedding for a seed: the gacha draw is just torch RNG."""
    if seed not in _speakers:
        torch.manual_seed(seed)
        _speakers[seed] = chat().sample_random_speaker()
    return _speakers[seed]


def resolve_seed(body: TtsBody) -> tuple[str, int]:
    presets = voice_presets()
    if body.seed is not None:
        return f"seed-{body.seed}", int(body.seed)
    voice_id = (body.voiceId or "").strip()
    if voice_id in presets:
        return voice_id, presets[voice_id]
    if voice_id.lstrip("-").isdigit():
        return f"seed-{voice_id}", int(voice_id)
    first = next(iter(presets.items()), ("女声1", 2222))
    return first[0], first[1]


def speed_prompt(speed: float | None) -> str:
    """[speed_N] prompt token: N = 0..9, 5 is the model default."""
    level = max(0, min(9, round(5 * float(speed or 1.0))))
    return f"[speed_{level}]"


def synthesize(
    text: str,
    seed: int,
    speed: float | None = None,
    temperature: float | None = None,
    top_p: float | None = None,
    top_k: int | None = None,
    refine: bool | None = None,
) -> np.ndarray:
    params = ChatTTS.Chat.InferCodeParams(
        spk_emb=speaker(seed),
        prompt=speed_prompt(speed),
        **({"temperature": temperature} if temperature is not None else {}),
        **({"top_P": top_p} if top_p is not None else {}),
        **({"top_K": top_k} if top_k is not None else {}),
    )
    refine_params = ChatTTS.Chat.RefineTextParams()
    wavs = chat().infer(
        text,
        params_infer_code=params,
        params_refine_text=refine_params,
        skip_refine_text=not (True if refine is None else refine),
    )
    if not wavs:
        raise RuntimeError("ChatTTS 未生成音频")
    wav = wavs[0]
    if wav.dtype != np.int16:
        wav = np.clip(np.asarray(wav, dtype=np.float32), -1.0, 1.0)
        wav = (wav * 32767).astype(np.int16)
    return wav.astype(np.int16)


def wav_bytes(wav: np.ndarray) -> bytes:
    import io

    buf = io.BytesIO()
    with wave.open(buf, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(SAMPLE_RATE)
        out.writeframes(wav.astype(np.int16).tobytes())
    return buf.getvalue()


@app.get("/health")
def health():
    presets = voice_presets()
    return {"ok": True, "engine": "chattts", "voices": [{"id": k, "seed": v} for k, v in presets.items()]}


@app.get("/voices")
def voices():
    presets = voice_presets()
    return [{"id": name, "label": name, "seed": seed} for name, seed in presets.items()]


@app.post("/tts")
def tts(body: TtsBody):
    text = (body.text or "").strip()
    if not text:
        return JSONResponse({"error": "text 不能为空"}, status_code=400)
    _, seed = resolve_seed(body)
    if not _generation_lock.acquire(blocking=False):
        return JSONResponse({"error": "配音服务正忙（上一段仍在生成）"}, status_code=429)
    try:
        wav = synthesize(
            text, seed, body.speed, body.temperature, body.topP, body.topK, body.refine
        )
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"error": str(exc)}, status_code=500)
    finally:
        _generation_lock.release()
    return Response(
        content=wav_bytes(wav), media_type="audio/wav", headers={"x-chattts-seed": str(seed)}
    )


@app.get("/preview/{voice_id}")
def preview(voice_id: str):
    presets = voice_presets()
    if voice_id not in presets:
        return JSONResponse({"error": f"未知音色: {voice_id}"}, status_code=404)
    preview_dir = Path(env("PREVIEW_DIR", str(SERVICE_DIR / "previews")) or "")
    preview_dir.mkdir(parents=True, exist_ok=True)
    cached = preview_dir / f"{voice_id}.wav"
    if cached.exists():
        return Response(content=cached.read_bytes(), media_type="audio/wav")
    text = env("PREVIEW_TEXT", "大家好，我是这个视频的配音。今天我们来聊一聊，怎样用更自然的声音做一条短视频。") or ""
    if not _generation_lock.acquire(blocking=False):
        return JSONResponse({"error": "配音服务正忙（上一段仍在生成）"}, status_code=429)
    try:
        raw = wav_bytes(synthesize(text, presets[voice_id]))
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"error": str(exc)}, status_code=500)
    finally:
        _generation_lock.release()
    cached.write_bytes(raw)
    return Response(content=raw, media_type="audio/wav")


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=int(env("PORT", "8788") or "8788"))
    args = parser.parse_args()
    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port)
