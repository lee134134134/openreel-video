#!/usr/bin/env python3
"""OpenReel local TTS service (indexTTS2).

Contract (matches apps/server/src/tts/indextts2.adapter.ts):
  GET  /health -> {"ok": true, "engine": "...", "clone": true|false}
  POST /tts {"text","voiceId?","speed?","emotion?","styleDegree?",
             "promptWav?","style?"}
       -> audio/wav

Engine: indexTTS2 through the official `indextts` package. Both the current
IndexTTS-2.5 (`indextts.infer_v2_5`) and the older IndexTTS-2
(`indextts.infer_v2`) layouts are supported. macOS `say` stays as an explicit
last resort on machines without the model (it is unavailable inside Docker).

"去 AI 味" is handled in three layers:
  - naturalize_text(): strip markdown/URLs/annotations, normalize punctuation,
    keep the script speakable;
  - the model's own prosody + reference voice;
  - master_wav(): gentle EQ, de-harsh, compression, EBU R128 loudness and
    micro-fades so the result sits like recorded speech.

Env (loaded from apps/server/.env):
  INDEXTTS2_ENGINE          auto | index | say
  INDEXTTS2_CFG_PATH        indexTTS2 config.yaml (default checkpoints/config.yaml)
  INDEXTTS2_MODEL_DIR       indexTTS2 checkpoint dir (default checkpoints)
  INDEXTTS2_DEVICE          auto | cpu | mps | cuda | cuda:0
  INDEXTTS2_FP16            0|1, half precision on GPU (IndexTTS-2)
  INDEXTTS2_BF16            0|1, bfloat16 (IndexTTS-2.5)
  INDEXTTS2_USE_CUDA_KERNEL  0|1, BigVGAN CUDA kernel
  INDEXTTS2_LANG            language for IndexTTS-2.5 (default ZH)
  INDEXTTS2_REF_AUDIO       reference sample for cloning (path/URL)
  INDEXTTS2_PROMPT_WAV      alias of REF_AUDIO used by the server adapter
  INDEXTTS2_DEAI            1 (default) master the output audio
  INDEXTTS2_SAY_*           tuning for the macOS say fallback
"""
import argparse
import inspect
import os
import re
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

app = FastAPI()

# Some debugging flows call this service directly from the Vite dev server.
# Without CORS the browser only reports "Failed to fetch"; mirror the API
# server's allowed dev origins so the real error (if any) is visible.
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:5174",
        "http://127.0.0.1:5174",
        "http://localhost:5199",
        "http://127.0.0.1:5199",
    ],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["x-indextts2-engine"],
)
SERVICE_DIR = Path(__file__).resolve().parent
ROOT = SERVICE_DIR.parent.parent
SAMPLES = SERVICE_DIR / "samples"

# Reuse the server .env so TTS tuning lives next to the rest of the config.
try:
    from dotenv import load_dotenv

    _env_file = ROOT / "apps" / "server" / ".env"
    if _env_file.exists():
        load_dotenv(_env_file, override=False)
except Exception:
    pass


def env(name: str, default: str | None = None) -> str | None:
    value = os.environ.get(f"INDEXTTS2_{name}")
    return default if value is None or value == "" else value


def env_flag(name: str, default: bool = True) -> bool:
    raw = env(name)
    if raw is None:
        return default
    return raw.strip().lower() not in ("0", "false", "no", "off", "")


class TtsBody(BaseModel):
    text: str
    voiceId: str | None = None
    speed: float | None = 1.0
    emotion: str | None = None
    styleDegree: float | None = None
    promptWav: str | None = None
    style: str | None = None


# --------------------------------------------------------------------------
# Text preparation (de-AI layer 1): make the script speakable.
# --------------------------------------------------------------------------

_QUOTE_MAP = str.maketrans({"“": "「", "”": "」", "‘": "「", "’": "」"})


def naturalize_text(text: str) -> str:
    """Deterministic cleanup before synthesis. Never rewrites wording."""
    t = str(text or "")
    if not t.strip():
        return ""
    t = re.sub(r"https?://\S+", "", t)
    t = re.sub(r"`([^`]+)`", r"\1", t)
    t = re.sub(r"\*\*([^*]+)\*\*", r"\1", t)
    t = re.sub(r"__([^_]+)__", r"\1", t)
    t = re.sub(r"^#{1,6}\s*", "", t, flags=re.M)
    t = re.sub(r"^\s*[-*•]\s+", "", t, flags=re.M)
    # Stage directions like [music] / （笑） are not speech.
    t = re.sub(r"\[[^\]]{0,30}\]", "", t)
    t = re.sub(r"【[^】]{0,30}】", "", t)
    t = re.sub(r"\((?:[^()]{0,20})\)", "", t)
    t = re.sub(r"（[^（）]{0,20}）", "", t)
    # "旁白：" / "Narrator:" speaker labels.
    t = re.sub(r"^\s*(?:旁白|画外音|字幕|narrator)\s*[：:]\s*", "", t, flags=re.I)
    t = t.translate(_QUOTE_MAP)
    t = re.sub(r"\.{3,}|…{2,}", "……", t)
    t = re.sub(r"[。，,.!！?？；;、]{2,}", lambda m: "。" if "。" in m.group(0) else m.group(0)[0], t)
    # Newlines are pauses: Chinese gets a comma, latin text a space.
    if re.search(r"[\u4e00-\u9fff]", t):
        t = re.sub(r"\s*\n+\s*", "，", t)
    else:
        t = re.sub(r"\s*\n+\s*", " ", t)
    t = re.sub(r"[ \t]{2,}", " ", t)
    t = re.sub(r"，{2,}", "，", t)
    return t.strip(" ，") or str(text).strip()


# --------------------------------------------------------------------------
# Audio helpers
# --------------------------------------------------------------------------


def ffmpeg_bin() -> str:
    return os.environ.get("FFMPEG_PATH") or shutil.which("ffmpeg") or "ffmpeg"


def run(cmd: list[str], timeout: int = 180) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)


def master_wav(wav: str) -> None:
    """De-AI layer 3: tame synthetic harshness, level it like speech."""
    if not env_flag("DEAI", True):
        return
    tmp = wav + ".master.wav"
    filters = [
        "highpass=f=70",
        "lowpass=f=12000",
        # Less mud, a little presence, softer sibilance.
        "equalizer=f=300:t=q:w=1:g=-1.5",
        "equalizer=f=3000:t=q:w=1.2:g=1.5",
        "equalizer=f=7000:t=q:w=1.5:g=-1.5",
        # Glue the dynamics like a spoken-word recording.
        "acompressor=threshold=-18dB:ratio=2.5:attack=8:release=150",
        # EBU R128 target for web speech; keeps loudness consistent per clip.
        "loudnorm=I=-16:TP=-1.5:LRA=11",
        "afade=t=in:d=0.008",
        "areverse",
        "afade=t=in:d=0.02",
        "areverse",
    ]
    cmd = [
        ffmpeg_bin(), "-y", "-hide_banner", "-i", wav,
        "-af", ",".join(filters), "-ar", "48000", "-ac", "1", tmp,
    ]
    try:
        if run(cmd, timeout=120).returncode == 0 and os.path.exists(tmp):
            os.replace(tmp, wav)
    except Exception:
        pass
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def resolve_reference(prompt_wav: str | None) -> str | None:
    """Pick the zero-shot reference voice: request > env > samples/reference.wav."""
    wav = (prompt_wav or env("REF_AUDIO") or env("PROMPT_WAV") or "").strip()
    if not wav:
        for name in ("reference.wav", "clone.wav", "sample.wav"):
            candidate = SAMPLES / name
            if candidate.exists():
                wav = str(candidate)
                break
    if not wav:
        return None
    if re.match(r"^(https?://|data:)", wav):
        return wav
    path = Path(wav).expanduser()
    if not path.is_absolute():
        for base in (Path.cwd(), SERVICE_DIR, ROOT):
            if (base / path).exists():
                path = base / path
                break
    if path.exists():
        return str(path.resolve())
    print(f"[indextts2] reference audio not found: {wav}", flush=True)
    return None


# --------------------------------------------------------------------------
# indexTTS2 (official indextts package)
# --------------------------------------------------------------------------

_index_model = None
_index_kind: str | None = None


def index_flavor() -> str | None:
    """Return the installed indexTTS generation: '2.5', '2' or None."""
    try:
        import indextts.infer_v2_5  # noqa: F401

        return "2.5"
    except Exception:
        pass
    try:
        import indextts.infer_v2  # noqa: F401

        return "2"
    except Exception:
        return None


def index_available() -> bool:
    return index_flavor() is not None


def resolve_device() -> str:
    wanted = (env("DEVICE", "auto") or "auto").strip().lower()
    if wanted != "auto":
        return wanted
    try:
        import torch

        if torch.cuda.is_available():
            return "cuda:0"
        if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            return "mps"
    except Exception:
        pass
    return "cpu"


def _filter_kwargs(fn, kwargs: dict) -> dict:
    """Keep only kwargs the installed indexTTS version accepts."""
    try:
        accepted = set(inspect.signature(fn).parameters)
    except (TypeError, ValueError):
        return kwargs
    if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in inspect.signature(fn).parameters.values()):
        return kwargs
    return {k: v for k, v in kwargs.items() if k in accepted}


def index_model():
    """Load indexTTS2 once. Fails with an actionable message, never silently."""
    global _index_model, _index_kind
    if _index_model is not None:
        return _index_model
    kind = index_flavor()
    if kind is None:
        raise RuntimeError(
            "IndexTTS2 未安装：请用 services/indextts2/docker-compose.yml 启动本地服务"
            "（Intel Mac 无法直接安装官方 torch 2.8 wheel）。"
        )
    module = "indextts.infer_v2_5" if kind == "2.5" else "indextts.infer_v2"
    try:
        IndexTTS2 = __import__(module, fromlist=["IndexTTS2"]).IndexTTS2
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"IndexTTS2 导入失败（{module}）：{exc}")
    cfg_path = env("CFG_PATH") or str(SERVICE_DIR / "checkpoints" / "config.yaml")
    model_dir = env("MODEL_DIR") or str(SERVICE_DIR / "checkpoints")
    if not Path(cfg_path).exists():
        raise RuntimeError(
            f"IndexTTS2 配置不存在：{cfg_path}（设置 INDEXTTS2_CFG_PATH / INDEXTTS2_MODEL_DIR）"
        )
    device = resolve_device()
    candidates = {
        "cfg_path": cfg_path,
        "model_dir": model_dir,
        "device": device,
        "use_fp16": env_flag("FP16", False) and device.startswith("cuda"),
        "use_bf16": env_flag("BF16", False) and device.startswith("cuda"),
        "use_cuda_kernel": env_flag("USE_CUDA_KERNEL", False) and device.startswith("cuda"),
        "use_deepspeed": False,
    }
    kwargs = _filter_kwargs(IndexTTS2, candidates)
    print(f"[indextts2] loading IndexTTS-{kind} {model_dir} device={device}", flush=True)
    try:
        _index_model = IndexTTS2(**kwargs)
        _index_kind = kind
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"IndexTTS2 模型加载失败：{exc}") from exc
    return _index_model


def synthesize_index(
    text: str,
    out_wav: str,
    speed: float,
    emotion: str | None,
    style_degree: float | None,
    style: str | None,
    prompt_wav: str | None,
) -> str:
    model = index_model()
    reference = resolve_reference(prompt_wav)
    if not reference:
        raise RuntimeError(
            "IndexTTS2 需要参考音色：把 3–10 秒干净人声放到 services/indextts2/samples/reference.wav，"
            "或设置 INDEXTTS2_REF_AUDIO / 请求里传 promptWav。"
        )
    spoken = naturalize_text(text)
    # IndexTTS-2.5 controls speaking rate with duration_factor (>1 = slower).
    tempo = max(0.5, min(2.0, float(speed or 1.0)))
    candidates = {
        "spk_audio_prompt": reference,
        "text": spoken,
        "output_path": out_wav,
        "lang": (env("LANG", "ZH") or "ZH").strip(),
        "duration_factor": 1.0 / max(0.5, min(2.0, tempo)),
        "verbose": True,
    }
    kwargs = _filter_kwargs(model.infer, {k: v for k, v in candidates.items() if v is not None})
    try:
        model.infer(**kwargs)
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"IndexTTS2 合成失败：{exc}") from exc
    if not os.path.exists(out_wav):
        raise RuntimeError("IndexTTS2 未生成音频文件")
    master_wav(out_wav)
    return f"indextts-{_index_kind}"


# --------------------------------------------------------------------------
# macOS say fallback (robotic, last resort; unavailable in Docker)
# --------------------------------------------------------------------------


def say_style(rate_scale: float, emotion: str | None, style_degree: float | None) -> tuple[int, int, int, int]:
    rate = env("SAY_RATE", "200")
    rate = int(float(rate or 200)) * float(rate_scale or 1.0)
    pbas = int(float(env("SAY_PBAS", "4") or 4))
    tail = int(float(env("TAIL_RISE", "10") or 10))
    breath_ms = int(float(env("BREATH_MS", "90") or 90))
    if isinstance(style_degree, (int, float)):
        pbas += int(round((float(style_degree) - 0.55) * 20))
    rate = max(130, min(320, int(round(rate))))
    return rate, pbas, max(0, tail), max(0, breath_ms)


def prepare_say_text(text: str, pbas: int, tail: int, breath_ms: int) -> str:
    """Keep punctuation (say derives prosody from it) and add one breath."""
    t = re.sub(r"\s*\n+\s*", "。", text.strip())
    t = re.sub(r"\s{2,}", " ", t)
    if breath_ms > 0:
        first = t.find("。")
        if 0 < first < len(t) - 2:
            t = f"{t[: first + 1]} [[slnc {breath_ms}]] {t[first + 1:]}"
    if tail:
        core = t.rstrip("。！？!?")
        at = max(0, len(core) - int(float(env("TAIL_CHARS", "4") or 4)))
        t = f"{t[:at]}[[pbas +{pbas + tail}]]{t[at:]}"
    return f"[[pbas +{pbas}]]{t}"


def macos_say_to_wav(text: str, out_wav: str, rate: int) -> None:
    say = shutil.which("say")
    if not say:
        raise RuntimeError("macOS say 不可用（Linux/Docker 环境请使用 IndexTTS2 引擎）")
    voice = env("SAY_VOICE", "Tingting") or "Tingting"
    aiff = out_wav + ".aiff"
    cmd = [say, "-v", voice, "-r", str(rate), "-o", aiff, text]
    proc = run(cmd, timeout=120)
    if proc.returncode != 0:
        cmd = [say, "-r", str(rate), "-o", aiff, text]
        proc = run(cmd, timeout=120)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.decode("utf-8", "ignore")[-400:])
    conv = run([ffmpeg_bin(), "-y", "-i", aiff, "-ac", "1", "-ar", "48000", out_wav], timeout=60)
    try:
        os.remove(aiff)
    except OSError:
        pass
    if conv.returncode != 0 or not os.path.exists(out_wav):
        raise RuntimeError(conv.stderr.decode("utf-8", "ignore")[-400:])


def synthesize_say(
    text: str,
    out_wav: str,
    speed: float,
    emotion: str | None,
    style_degree: float | None,
    style: str | None,
) -> str:
    rate, pbas, tail, breath_ms = say_style(float(speed or 1.0), emotion, style_degree)
    spoken = prepare_say_text(naturalize_text(text), pbas, tail, breath_ms)
    macos_say_to_wav(spoken, out_wav, rate)
    master_wav(out_wav)
    return "macos-say-fallback"


# --------------------------------------------------------------------------
# Engine dispatch
# --------------------------------------------------------------------------


class BusyError(RuntimeError):
    """Another synthesis is still running on this single-process service."""


# One generation at a time: concurrent CPU generations thrash the cores and
# can push a single request past the client timeout.
_generation_lock = threading.Lock()


def synthesize(
    text: str,
    out_wav: str,
    speed: float,
    voice_id: str | None,
    emotion: str | None,
    style_degree: float | None = None,
    style: str | None = None,
    prompt_wav: str | None = None,
) -> str:
    if not _generation_lock.acquire(blocking=False):
        raise BusyError("配音服务正忙（上一段仍在生成），请稍后重试或缩短文本")
    try:
        return _synthesize_engine(
            text, out_wav, speed, voice_id, emotion, style_degree, style, prompt_wav,
        )
    finally:
        _generation_lock.release()


def _synthesize_engine(
    text: str,
    out_wav: str,
    speed: float,
    voice_id: str | None,
    emotion: str | None,
    style_degree: float | None = None,
    style: str | None = None,
    prompt_wav: str | None = None,
) -> str:
    engine = (env("ENGINE", "auto") or "auto").strip().lower()
    if engine in ("index", "indextts2", "index-tts2", "real"):
        return synthesize_index(text, out_wav, speed, emotion, style_degree, style, prompt_wav)
    if engine in ("say", "macos"):
        return synthesize_say(text, out_wav, speed, emotion, style_degree, style)
    # auto: indexTTS2 when installed, otherwise the say fallback.
    if index_available():
        return synthesize_index(text, out_wav, speed, emotion, style_degree, style, prompt_wav)
    return synthesize_say(text, out_wav, speed, emotion, style_degree, style)


@app.get("/health")
def health():
    reference = resolve_reference(None)
    kind = index_flavor()
    return {
        "ok": True,
        "engine": f"indextts-{kind}" if kind else "macos-say",
        "fallback": "macos-say" if kind else "none",
        "clone": bool(reference),
        "device": resolve_device() if kind else None,
    }


@app.post("/tts")
def tts(body: TtsBody):
    text = (body.text or "").strip()
    if not text:
        return JSONResponse({"error": "text 不能为空"}, status_code=400)
    speed = float(body.speed or 1.0)
    with tempfile.TemporaryDirectory(prefix="indextts2-") as td:
        out_wav = os.path.join(td, "out.wav")
        try:
            engine = synthesize(
                text,
                out_wav,
                speed,
                body.voiceId,
                body.emotion,
                body.styleDegree,
                body.style,
                body.promptWav,
            )
        except BusyError as e:
            return JSONResponse({"error": str(e)}, status_code=429)
        except Exception as e:  # noqa: BLE001
            return JSONResponse({"error": str(e)}, status_code=500)
        data = Path(out_wav).read_bytes()
        return Response(
            content=data,
            media_type="audio/wav",
            headers={"x-indextts2-engine": engine},
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=int(env("PORT", "8787") or "8787"))
    args = parser.parse_args()
    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port)
