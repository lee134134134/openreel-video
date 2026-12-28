#!/usr/bin/env python3
"""OpenReel local TTS service (indexTTS2).

Contract (matches apps/server/src/tts/indextts2.adapter.ts):
  GET  /health -> {"ok": true, "engine": "...", "clone": true|false}
  POST /tts {"text","voiceId?","speed?","emotion?","styleDegree?",
             "promptWav?","emotionPromptWav?","style?"}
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
  INDEXTTS2_EMOTION        warm|happy|gentle|serious|sad|excited|calm|neutral|flat
  INDEXTTS2_EMO_GAIN       emotion strength multiplier (default 1.35)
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
from typing import Literal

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


def _voices_dir() -> Path:
    configured = os.environ.get("INDEXTTS2_VOICES_DIR", "").strip()
    return Path(configured) if configured else SERVICE_DIR / "voices"


VOICES = _voices_dir()
VOICE_EXTS = (".wav", ".mp3", ".m4a", ".flac", ".ogg")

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


def env_number(name: str) -> float | None:
    """Optional numeric env knob: None when unset so the model default stays."""
    raw = env(name)
    if raw is None:
        return None
    try:
        return float(raw)
    except ValueError:
        return None


class TtsBody(BaseModel):
    text: str
    voiceId: str | None = None
    speed: float | None = 1.0
    emotion: str | None = None
    styleDegree: float | None = None
    promptWav: str | None = None
    emotionPromptWav: str | None = None
    # Reserved/informational: IndexTTS-2.5 controls timbre/emotion via promptWav/emo_vector.
    style: str | None = None
    # Strict article-narration policy. Omit both fields only for legacy callers.
    lang: Literal["ZH"] | None = None
    engine: Literal["index"] | None = None


class VerifyBody(BaseModel):
    audioPath: str
    lang: str | None = "zh"
    model: str | None = None
    timestamps: bool = False


class VerifySpeakerBody(BaseModel):
    audioPath: str
    referencePath: str


# --------------------------------------------------------------------------
# Text preparation (de-AI layer 1): make the script speakable.
# --------------------------------------------------------------------------

_QUOTE_MAP = str.maketrans({"“": "「", "”": "」", "‘": "「", "’": "」"})

# Full-width alphanumerics confuse the tokenizer/prosody at mixed-language
# boundaries (e.g. "２.０" vs "2.0"), so normalize them to half-width first.
_FULLWIDTH_ALNUM = str.maketrans(
    "０１２３４５６７８９ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲＳＴＵＶＷＸＹＺａｂｃｄｅｆｇｈｉｊｋｌｍｎｏｐｑｒｓｔｕｖｗｘｙｚ",
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
)


_TERMINAL_PUNCT = "。！？!?…"
_DANGLING_END_RE = re.compile(r"(?:[等及与和的地得在把被将对向给从比按由把让跟而但或且并则即很更最太]|以及|还有|例如|比如|包括|因为|所以|如果|虽然|由于)$")


def validate_text_integrity(text: str) -> list[str]:
    """Best-effort checks for truncated/incomplete script text."""
    issues: list[str] = []
    t = str(text or "").strip()
    if not t:
        return ["empty: 文本为空"]
    if len(t) >= 4 and not re.search(r"[。！？!?…」”\"')）]$", t):
        # Missing terminal punctuation is suspicious for a complete sentence/segment.
        if _DANGLING_END_RE.search(t):
            issues.append("truncated: 文本疑似在词语中间截断（结尾悬空）")
        else:
            issues.append("missing-terminal-punct: 文本缺少句末标点，可能被截断")
    # Broken bracket/quote pairs are a common sign of truncation.
    pairs = [("「", "」"), ("（", "）"), ("(", ")"), ("[", "]"), ("【", "】")]
    for left, right in pairs:
        if t.count(left) != t.count(right):
            issues.append(f"unbalanced-bracket: 括号不成对（{left}{right}）")
            break
    # Very short tail after a comma/colon can indicate cut-off.
    if re.search(r"[，,：:、]$", t):
        issues.append("truncated: 文本以逗号/冒号结尾，疑似未说完")
    return issues


def _ensure_terminal_punctuation(text: str) -> str:
    t = str(text or "").strip()
    if not t:
        return t
    if re.search(r"[。！？!?…]$", t):
        return t
    # Keep closing quotes/brackets, add a period before nothing else.
    if re.search(r"[」”\"')）\]】]$", t):
        return t
    return f"{t}。"


def _group_long_enumerations(text: str) -> str:
    """Turn every Nth 、 of a long enumeration into a comma.

    A run like "脚本、素材、配音、渲染、剪辑、发布" is read flat and rushed
    ("赶字"). Grouping items in pairs gives the model a prosodic boundary to
    breathe at. Punctuation only: no words are added, removed or reordered.
    Disabled with INDEXTTS2_ENUM_GROUP=0; group size is the configured value.
    """
    configured = env_number("ENUM_GROUP")
    every = 2 if configured is None else int(configured)
    if every <= 0:
        return text
    out: list[str] = []
    for sentence in re.split(r"(?<=[。！？!?…；;])", text):
        if sentence.count("、") < 4:
            out.append(sentence)
            continue
        buffer: list[str] = []
        seen = 0
        for char in sentence:
            if char == "、":
                seen += 1
                buffer.append("，" if seen % every == 0 else "、")
            else:
                buffer.append(char)
        out.append("".join(buffer))
    return "".join(out)


# Chinese polyphone / error-prone character corrections. IndexTTS2's G2P
# picks one reading for a polyphone; a stable spoken context lets us pin it.
# Values MUST use IndexTTS2's G2P pronunciation annotation `<字|拼音+声调数字>`
# (e.g. `<扛|kang2>`): the frontend protects it through normalize, then
# infer's apply_pronunciation_annotations turns it into
# `<|SPECIAL_TOKEN_2|>KANG2<|SPECIAL_TOKEN_2|>` so the model reads the pinned
# phonemes. NEVER emit bare pinyin (e.g. `替你kang2`) — the tokenizer splits it
# into latin phoneme tokens and the model reads "alien" gibberish.
# Keep in sync with checkpoints/glossary.yaml and the server-side map.
_ZH_PRONUNCIATION_FIXES: dict[str, str] = {
    "替你扛": "替你<扛|kang2>",  # káng 口语；gāng 仅文读（力能扛鼎）
    "扛住": "<扛|kang2>住",
    "扛起": "<扛|kang2>起",
    "扛了": "<扛|kang2>了",
    "硬扛": "硬<扛|kang2>",
    "肩膀": "<肩|jian1><膀|bang3>",  # jiānbǎng；膀 多音（膀胱 páng）
}


def _apply_zh_pronunciation_fixes(text: str) -> str:
    t = str(text or "")
    for term, reading in _ZH_PRONUNCIATION_FIXES.items():
        if term in t:
            t = t.replace(term, reading)
    return t


def naturalize_text(text: str) -> str:
    """Deterministic cleanup before synthesis. Never rewrites wording."""
    t = str(text or "")
    if not t.strip():
        return ""
    t = _apply_zh_pronunciation_fixes(t)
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
    t = t.translate(_FULLWIDTH_ALNUM)
    t = re.sub(r"\.{3,}|…{2,}", "……", t)
    # Normalize repeated punctuation but keep sentence-ending strength.
    t = re.sub(r"[。！？!?]{2,}", lambda m: m.group(0)[-1], t)
    t = re.sub(r"[，,、；;：:]{2,}", lambda m: m.group(0)[0], t)
    # Newlines are pauses: paragraph break gets a period, soft break gets a comma.
    if re.search(r"[\u4e00-\u9fff]", t):
        t = re.sub(r"[ \t]*\n{2,}[ \t]*", "。", t)
        t = re.sub(r"[ \t]*\n+[ \t]*", "，", t)
    else:
        t = re.sub(r"\s*\n+\s*", " ", t)
    t = re.sub(r"[ \t]{2,}", " ", t)
    t = re.sub(r"，{2,}", "，", t)
    t = re.sub(r"。{2,}", "。", t)
    # Mixed Chinese/Latin text tokenizes better with a thin space at the
    # boundary ("OpenReel2.0的目标" -> "OpenReel 2.0 的目标").
    t = re.sub(r"([\u4e00-\u9fff])([A-Za-z0-9])", r"\1 \2", t)
    t = re.sub(r"([A-Za-z0-9])([\u4e00-\u9fff])", r"\1 \2", t)
    # No space before Chinese punctuation or after an opening bracket.
    t = re.sub(r"\s+([，。！？、；：）」』】])", r"\1", t)
    t = re.sub(r"([（「『【])\s+", r"\1", t)
    # Long enumerations get breathing groups instead of one flat run.
    t = _group_long_enumerations(t)
    # Keep terminal punctuation (critical for natural sentence-final F0 downtrend).
    t = t.strip()
    t = re.sub(r"^[，,、；;：:\s]+", "", t)
    t = re.sub(r"[，,、；;：:\s]+$", "", t)
    return t or str(text).strip()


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
    # Pad longer than the fade so the fade only touches added silence: a short
    # pad + long fade was clipping the model's natural sentence-final decay.
    tail_fade_ms = max(40, min(300, int(env_number("TAIL_FADE_MS") or 60)))
    tail_pad_ms = max(120, min(500, int(env_number("TAIL_PAD_MS") or 160)))
    tail_fade = tail_fade_ms / 1000.0
    tail_pad = tail_pad_ms / 1000.0
    filters = [
        "highpass=f=65",
        "lowpass=f=13500",
        # Less mud, a little presence, softer sibilance.
        "equalizer=f=280:t=q:w=1:g=-1.2",
        "equalizer=f=3200:t=q:w=1.1:g=1.0",
        "equalizer=f=7500:t=q:w=1.4:g=-1.0",
        # Glue the dynamics like a spoken-word recording.
        "acompressor=threshold=-20dB:ratio=2.2:attack=10:release=180:makeup=1",
        # EBU R128 target for web speech; keeps loudness consistent per clip.
        "loudnorm=I=-16:TP=-1.5:LRA=11",
        # Small tail room prevents hard truncation when the model ends abruptly.
        f"apad=pad_dur={tail_pad:.3f}",
        "afade=t=in:st=0:d=0.012",
        "areverse",
        f"afade=t=in:st=0:d={tail_fade:.3f}",
        "areverse",
    ]
    cmd = [
        ffmpeg_bin(), "-y", "-hide_banner", "-i", wav,
        "-af", ",".join(filters), "-ar", "48000", "-ac", "1", tmp,
    ]
    try:
        proc = run(cmd, timeout=120)
        if proc.returncode == 0 and os.path.exists(tmp):
            os.replace(tmp, wav)
        elif proc.returncode != 0:
            print(f"[indextts2] master_wav skipped: {proc.stderr.decode('utf-8', 'ignore')[-240:]}", flush=True)
    except Exception:
        pass
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def list_voices() -> list[str]:
    """Installed voice ids discovered in the voices directory (filename without extension)."""
    if not VOICES.exists():
        return []
    names: list[str] = []
    for candidate in sorted(VOICES.iterdir()):
        if candidate.is_file() and candidate.suffix.lower() in VOICE_EXTS:
            names.append(candidate.stem)
    return names


def resolve_voice_file(voice_id: str | None) -> str | None:
    """Map a voiceId to `<voices>/<voiceId>.<ext>` when present (locked to the dir)."""
    raw = (voice_id or "").strip()
    if not raw or raw in ("default", "自动", "auto"):
        return None
    name = Path(raw).name
    if Path(name).suffix.lower() in VOICE_EXTS:
        candidates = [VOICES / name]
    else:
        candidates = [VOICES / f"{name}{ext}" for ext in VOICE_EXTS]
    for candidate in candidates:
        try:
            resolved = candidate.resolve()
        except OSError:
            continue
        if resolved.exists() and resolved.is_file() and str(resolved).startswith(str(VOICES.resolve())):
            return str(resolved)
    return None


_REF_CHECK_CACHE: dict[str, float] = {}


def _check_reference_audio(path: str) -> None:
    """P1-4 admission check: warn on bad reference audio (non-blocking)."""
    try:
        st = os.stat(path)
        key = f"{path}:{st.st_size}:{int(st.st_mtime)}"
    except Exception:
        return
    now = __import__("time").time()
    if key in _REF_CHECK_CACHE and now - _REF_CHECK_CACHE[key] < 300:
        return
    _REF_CHECK_CACHE[key] = now
    ffprobe = os.environ.get("FFPROBE_PATH", "ffprobe")
    try:
        p = subprocess.run(
            [ffprobe, "-v", "error", "-select_streams", "a:0",
             "-show_entries", "stream=sample_rate,channels,duration:format=duration",
             "-of", "default=noprint_wrappers=1:nokey=0", path],
            capture_output=True, text=True, timeout=10,
        )
        out = (p.stdout or "") + "\n" + (p.stderr or "")
    except Exception as e:
        print(f"[indextts2] reference-audio check skipped (ffprobe unavailable): {e}", flush=True)
        return

    def _num(name: str) -> float | None:
        m = re.search(rf"{re.escape(name)}=([0-9.]+)", out)
        return float(m.group(1)) if m else None

    dur = _num("duration")
    sr = _num("sample_rate")
    ch = _num("channels")
    warnings: list[str] = []
    if dur is not None:
        if dur < 3.0:
            warnings.append(f"时长过短({dur:.2f}s < 3s)，音色克隆不稳")
        elif dur > 15.0:
            warnings.append(f"时长偏长({dur:.2f}s > 15s)，建议 5-10s 干净样本")
    if ch is not None and int(ch) != 1:
        warnings.append(f"非单声道(channels={int(ch)})，建议单声道")
    ffmpeg = os.environ.get("FFMPEG_PATH", "ffmpeg")
    try:
        q = subprocess.run(
            [ffmpeg, "-hide_banner", "-i", path, "-af", "silencedetect=noise=-35dB:d=0.3,volumedetect", "-f", "null", "-"],
            capture_output=True, text=True, timeout=20,
        )
        qout = q.stderr or ""
        m = re.search(r"max_volume:\s*(-?[0-9.]+)\s*dB", qout)
        if m and float(m.group(1)) > -0.3:
            warnings.append(f"可能削波(max_volume={m.group(1)}dB)")
        silences = [float(x) for x in re.findall(r"silence_duration:\s*([0-9.]+)", qout)]
        if dur and silences:
            silent = sum(silences)
            if silent / max(dur, 0.001) > 0.35:
                warnings.append(f"静音占比偏高({silent:.2f}s/{dur:.2f}s)")
    except Exception:
        pass
    if warnings:
        print(f"[indextts2] reference-audio warning: {path} :: {'; '.join(warnings)}", flush=True)
    else:
        print(f"[indextts2] reference-audio ok: {path} (dur={dur}, sr={sr}, ch={ch})", flush=True)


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
        resolved = str(path.resolve())
        _check_reference_audio(resolved)
        return resolved
    print(f"[indextts2] reference audio not found: {wav}", flush=True)
    return None


# --------------------------------------------------------------------------
# indexTTS2 (official indextts package)
# --------------------------------------------------------------------------

# Emotion vectors in the model's fixed order:
# [happy, angry, sad, afraid, disgusted, melancholic, surprised, calm].
# Values are normalized by the model (bias + 0.8 total cap) before inference.
_EMOTION_VECTORS: dict[str, list[float]] = {
    "flat": [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
    "neutral": [0.15, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.25],
    "warm": [0.3, 0.0, 0.0, 0.0, 0.0, 0.05, 0.05, 0.3],
    "happy": [0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.1, 0.15],
    "gentle": [0.2, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.4],
    "serious": [0.0, 0.0, 0.15, 0.0, 0.0, 0.25, 0.0, 0.3],
    "sad": [0.0, 0.0, 0.45, 0.0, 0.0, 0.25, 0.0, 0.05],
    "excited": [0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.2, 0.05],
    "calm": [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.55],
}
_EMOTION_ALIASES = {
    "中性": "neutral",
    "温暖": "warm",
    "开心": "happy",
    "高兴": "happy",
    "温柔": "gentle",
    "严肃": "serious",
    "悲伤": "sad",
    "激动": "excited",
    "平静": "calm",
    "平淡": "flat",
}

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


def inspect_reference_audio(ref_path: str) -> list[str]:
    """Quick non-blocking health check on the reference voice file."""
    warnings: list[str] = []
    if not ref_path or re.match(r"^(https?://|data:)", ref_path) or not os.path.exists(ref_path):
        return warnings
    try:
        import librosa
        import numpy as np

        wav, sr = librosa.load(ref_path, sr=16000, mono=True)
        dur = len(wav) / float(sr) if sr else 0.0
        if dur < 3.0:
            warnings.append(f"参考音频偏短（{dur:.1f}s < 3s），可能影响音色克隆稳定性")
        elif dur > 15.0:
            warnings.append(f"参考音频偏长（{dur:.1f}s > 15s），建议裁剪为 5–10s 干净人声")
        if len(wav) > 0:
            rms = float(np.sqrt(np.mean(wav ** 2)))
            peak = float(np.max(np.abs(wav)))
            if rms < 0.005:
                warnings.append("参考音频音量过低或接近静音")
            if peak >= 0.99:
                warnings.append("参考音频疑似削波（peak >= 0.99），建议重新录制或限幅")
    except Exception:
        pass
    return warnings


_checked_refs: set[str] = set()
_campplus_verify_model = None
_verify_lock = threading.Lock()


def _get_campplus_model():
    global _campplus_verify_model
    if _campplus_verify_model is not None:
        return _campplus_verify_model
    if _index_model is not None and hasattr(_index_model, "campplus_model"):
        _campplus_verify_model = _index_model.campplus_model
        return _campplus_verify_model
    import torch
    from indextts.s2mel.modules.campplus.DTDNN import CAMPPlus

    model_dir = env("MODEL_DIR") or str(SERVICE_DIR / "checkpoints")
    ckpt = os.path.join(model_dir, "hf_cache", "campplus_cn_common.bin")
    if not os.path.isfile(ckpt):
        raise FileNotFoundError(f"CAM++ 权重不存在: {ckpt}")
    m = CAMPPlus(feat_dim=80, embedding_size=192)
    m.load_state_dict(torch.load(ckpt, map_location="cpu"))
    m.eval()
    _campplus_verify_model = m
    return m


def _extract_speaker_embedding(audio_path: str):
    import librosa
    import torch
    import torchaudio

    wav, _ = librosa.load(audio_path, sr=16000, mono=True)
    if len(wav) < 1600:
        raise ValueError("音频过短，无法提取声纹")
    model = _get_campplus_model()
    device = next(model.parameters()).device
    tensor = torch.from_numpy(wav).float().unsqueeze(0).to(device)
    feat = torchaudio.compliance.kaldi.fbank(tensor, num_mel_bins=80, dither=0, sample_frequency=16000)
    feat = feat - feat.mean(dim=0, keepdim=True)
    with torch.no_grad():
        emb = model(feat.unsqueeze(0)).squeeze(0).detach().float().cpu()
    return torch.nn.functional.normalize(emb, dim=0)


def synthesize_index(
    text: str,
    out_wav: str,
    speed: float,
    emotion: str | None,
    style_degree: float | None,
    prompt_wav: str | None,
    emotion_prompt_wav: str | None = None,
    lang: str | None = None,
) -> str:
    if lang is not None and lang != "ZH":
        raise ValueError("IndexTTS严格普通话策略仅允许lang=ZH")
    model = index_model()
    reference = resolve_reference(prompt_wav)
    if not reference:
        raise RuntimeError(
            "IndexTTS2 需要参考音色：把 3–10 秒干净人声放到 services/indextts2/samples/reference.wav，"
            "或设置 INDEXTTS2_REF_AUDIO / 请求里传 promptWav。"
        )
    if reference not in _checked_refs:
        _checked_refs.add(reference)
        ref_warnings = inspect_reference_audio(reference)
        if ref_warnings:
            print(f"[indextts2] reference audio warnings ({reference}): {' | '.join(ref_warnings)}", flush=True)
    raw = str(text or "").strip()
    issues = validate_text_integrity(raw)
    if issues:
        print(f"[indextts2] text integrity warnings: {' | '.join(issues)} :: {raw[-40:]!r}", flush=True)
    spoken = naturalize_text(text)
    spoken = _ensure_terminal_punctuation(spoken)
    if not spoken:
        raise RuntimeError("text 不能为空")
    # IndexTTS-2.5 controls speaking rate with duration_factor (>1 = slower).
    tempo = max(0.5, min(2.0, float(speed or 1.0)))
    # Emotion guidance without loading the extra QwenEmotion model: use the
    # model's built-in 8-D emotion vector. styleDegree (0.3-0.9 from the API)
    # is boosted by EMO_GAIN so narration sounds warmer rather than flat.
    emotion_key = (emotion or env("EMOTION", "warm") or "warm").strip().lower()
    emotion_key = _EMOTION_ALIASES.get(emotion_key, emotion_key)
    emo_vector = list(_EMOTION_VECTORS.get(emotion_key, _EMOTION_VECTORS["neutral"]))
    try:
        emo_vector = model.normalize_emo_vec(emo_vector, apply_bias=True)
    except Exception:
        pass
    # Concrete emotions beat a diffuse blend: keep only the strongest dims and
    # preserve the original total so the emotion stays as strong, not weaker.
    sparsity = int(env_number("EMO_SPARSITY") or 0)
    if 0 < sparsity < len(emo_vector):
        total = sum(emo_vector)
        order = sorted(range(len(emo_vector)), key=lambda i: abs(emo_vector[i]), reverse=True)
        keep = set(order[:sparsity])
        emo_vector = [v if i in keep else 0.0 for i, v in enumerate(emo_vector)]
        kept = sum(emo_vector)
        if kept > 0 and total > 0:
            emo_vector = [v * min(1.0, total / kept) for v in emo_vector]
    gained = env_number("EMO_GAIN")
    gain = gained if gained is not None else 1.35
    base_alpha = float(style_degree) if isinstance(style_degree, (int, float)) else 0.55
    alpha_override = env_number("EMO_ALPHA")
    emo_alpha = max(
        0.0,
        min(1.0, alpha_override if alpha_override is not None else base_alpha * gain),
    )
    # A separate emotion reference carries prosody only; the speaker reference
    # above still owns identity. The model ignores emo_audio_prompt whenever an
    # emo_vector is sent, so the vector is dropped when a reference is given.
    emotion_reference = resolve_reference(emotion_prompt_wav) if emotion_prompt_wav else None
    # Sampling diversity: unset knobs keep the model defaults
    # (temperature 0.8 / top_p 0.8 / top_k 30 / repetition_penalty 10).
    sampling = {
        "temperature": env_number("TEMPERATURE"),
        "top_p": env_number("TOP_P"),
        "top_k": env_number("TOP_K"),
        "repetition_penalty": env_number("REPETITION_PENALTY"),
        "num_beams": env_number("NUM_BEAMS"),
        "length_penalty": env_number("LENGTH_PENALTY"),
    }
    # Optional prosody knobs passed straight to the model: the silence between
    # its internal segments (default 200 ms) and how much text one segment may
    # hold (default 120 tokens).
    interval_ms = env_number("INTERVAL_SILENCE_MS")
    segment_tokens = env_number("SEGMENT_TOKENS")
    candidates = {
        "spk_audio_prompt": reference,
        "text": spoken,
        "output_path": out_wav,
        "lang": (lang or env("LANG", "ZH") or "ZH").strip(),
        "duration_factor": 1.0 / max(0.5, min(2.0, tempo)),
        "emo_vector": None if emotion_reference else emo_vector,
        "emo_audio_prompt": emotion_reference,
        "emo_alpha": emo_alpha,
        "verbose": True,
        "temperature": sampling["temperature"],
        "top_p": sampling["top_p"],
        "top_k": int(sampling["top_k"]) if sampling["top_k"] is not None else None,
        "repetition_penalty": sampling["repetition_penalty"],
        "num_beams": int(sampling["num_beams"]) if sampling["num_beams"] is not None else None,
        "length_penalty": sampling["length_penalty"],
        "interval_silence": int(interval_ms) if interval_ms is not None else None,
        "max_text_tokens_per_segment": int(segment_tokens) if segment_tokens is not None else None,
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
    prompt_wav: str | None = None,
    emotion_prompt_wav: str | None = None,
    lang: str | None = None,
    engine: str | None = None,
) -> str:
    if not _generation_lock.acquire(blocking=False):
        raise BusyError("配音服务正忙（上一段仍在生成），请稍后重试或缩短文本")
    try:
        return _synthesize_engine(
            text, out_wav, speed, voice_id, emotion, style_degree, prompt_wav,
            emotion_prompt_wav, lang, engine,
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
    prompt_wav: str | None = None,
    emotion_prompt_wav: str | None = None,
    lang: str | None = None,
    requested_engine: str | None = None,
) -> str:
    if (lang is None) != (requested_engine is None):
        raise ValueError("严格TTS策略必须同时指定lang=ZH和engine=index")
    if requested_engine is not None and (lang != "ZH" or requested_engine != "index"):
        raise ValueError("严格TTS策略仅支持lang=ZH和engine=index")
    # Voice asset convention: `services/indextts2/voices/<voiceId>.wav`
    # (or INDEXTTS2_VOICE_MAP in the server adapter) resolves to a promptWav.
    if voice_id and not prompt_wav:
        voice_ref = resolve_voice_file(voice_id)
        if voice_ref:
            prompt_wav = voice_ref
    engine = (requested_engine or env("ENGINE", "auto") or "auto").strip().lower()
    if engine in ("index", "indextts2", "index-tts2", "real"):
        return synthesize_index(text, out_wav, speed, emotion, style_degree, prompt_wav, emotion_prompt_wav, lang)
    if engine in ("say", "macos"):
        return synthesize_say(text, out_wav, speed, emotion, style_degree)
    # auto: indexTTS2 when installed, otherwise the say fallback.
    if index_available():
        return synthesize_index(text, out_wav, speed, emotion, style_degree, prompt_wav, emotion_prompt_wav, lang)
    return synthesize_say(text, out_wav, speed, emotion, style_degree)


@app.get("/health")
def health():
    reference = resolve_reference(None)
    kind = index_flavor()
    return {
        "ok": True,
        "engine": f"indextts-{kind}" if kind else "macos-say",
        # Empty when the real indexTTS2 engine is active; only report the
        # macOS `say` fallback when the model is actually unavailable.
        "fallback": "" if kind else "macos-say",
        "clone": bool(reference),
        "device": resolve_device() if kind else None,
        "voices": list_voices(),
    }


def _clear_torch_cache():
    try:
        import gc, torch
        gc.collect()
        if hasattr(torch, "mps") and hasattr(torch.mps, "empty_cache"):
            torch.mps.empty_cache()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


@app.post("/tts")
def tts(body: TtsBody):
    text = (body.text or "").strip()
    if not text:
        return JSONResponse({"error": "text 不能为空"}, status_code=400)
    if (body.lang is None) != (body.engine is None):
        return JSONResponse(
            {"error": "严格TTS策略必须同时指定lang=ZH和engine=index"},
            status_code=422,
        )
    speed = float(body.speed or 1.0)
    with tempfile.TemporaryDirectory(prefix="indextts2-") as td:
        out_wav = os.path.join(td, "out.wav")

        def _run():
            # body.style is accepted for backward compat but no engine consumes it.
            return synthesize(
                text,
                out_wav,
                speed,
                body.voiceId,
                body.emotion,
                body.styleDegree,
                body.promptWav,
                body.emotionPromptWav,
                body.lang,
                body.engine,
            )

        try:
            engine = _run()
        except BusyError as e:
            return JSONResponse({"error": str(e)}, status_code=429)
        except Exception as e:  # noqa: BLE001
            msg = str(e)
            # M6 32GB: MPS may OOM on long/segmented loads. Auto-fallback to CPU once.
            device_now = (os.environ.get("INDEXTTS2_DEVICE", "auto") or "auto").lower()
            if "MPS backend out of memory" in msg and device_now in ("auto", "mps"):
                global _index_model, _index_kind
                print("[indextts2] MPS OOM detected; falling back to CPU for stability", flush=True)
                _index_model = None
                _index_kind = None
                os.environ["INDEXTTS2_DEVICE"] = "cpu"
                _clear_torch_cache()
                try:
                    engine = _run()
                except Exception as e2:  # noqa: BLE001
                    _clear_torch_cache()
                    return JSONResponse({"error": str(e2)}, status_code=500)
            else:
                _clear_torch_cache()
                return JSONResponse({"error": msg}, status_code=500)
        data = Path(out_wav).read_bytes()
        _clear_torch_cache()
        return Response(
            content=data,
            media_type="audio/wav",
            headers={"x-indextts2-engine": engine},
        )


@app.post("/verify")
def verify_asr(body: VerifyBody):
    """Persistent local ASR verification endpoint (reuses mlx_whisper model in memory)."""
    audio_path = (body.audioPath or "").strip()
    if not audio_path or not os.path.isfile(audio_path):
        return JSONResponse({"ok": False, "error": f"音频文件不存在: {audio_path}"}, status_code=400)
    model_name = (body.model or env("VERIFY_MODEL") or "mlx-community/whisper-small-mlx").strip()
    lang = (body.lang or env("VERIFY_LANG") or "zh").strip() or None
    os.environ.setdefault("HF_ENDPOINT", os.environ.get("HF_ENDPOINT", "https://hf-mirror.com"))
    with _verify_lock:
        try:
            import mlx_whisper

            out = mlx_whisper.transcribe(audio_path, path_or_hf_repo=model_name, language=lang)
            text = (out.get("text") or "").strip()
            payload: dict = {"ok": True, "transcript": text, "backend": "mlx_whisper-http"}
            if body.timestamps:
                segs = out.get("segments") or []
                payload["segments"] = [
                    {
                        "startSec": round(float(s.get("start", 0.0)), 2),
                        "endSec": round(float(s.get("end", 0.0)), 2),
                        "text": str(s.get("text", "")).strip(),
                    }
                    for s in segs
                    if str(s.get("text", "")).strip()
                ]
            return payload
        except Exception as exc:  # noqa: BLE001
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=500)


@app.post("/verify-speaker")
def verify_speaker(body: VerifySpeakerBody):
    """Speaker timbre similarity check reusing local CAM++ weights."""
    audio_path = (body.audioPath or "").strip()
    ref_path = resolve_reference(body.referencePath) or (body.referencePath or "").strip()
    if not audio_path or not os.path.isfile(audio_path):
        return JSONResponse({"ok": False, "error": f"待检音频不存在: {audio_path}"}, status_code=400)
    if not ref_path or not os.path.isfile(ref_path):
        return JSONResponse({"ok": False, "error": f"参考音频不存在: {ref_path}"}, status_code=400)
    with _verify_lock:
        try:
            emb_a = _extract_speaker_embedding(audio_path)
            emb_b = _extract_speaker_embedding(ref_path)
            sim = float((emb_a * emb_b).sum().item())
            return {"ok": True, "similarity": round(max(-1.0, min(1.0, sim)), 4), "backend": "campplus-http"}
        except Exception as exc:  # noqa: BLE001
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=500)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=int(env("PORT", "8787") or "8787"))
    args = parser.parse_args()
    voices = list_voices()
    print(
        f"[indextts2] voices dir: {VOICES} ({len(voices)} voice(s){': ' + ', '.join(voices) if voices else ''})",
        flush=True,
    )
    if not voices:
        print(
            "[indextts2] voices/ 为空：可放入 3–10 秒参考人声 <voiceId>.wav，"
            "并设置 INDEXTTS2_VOICES_DIR=/voices（容器）或 INDEXTTS2_VOICE_MAP=音色=/voices/音色.wav；"
            "默认回退到 samples/reference.wav。",
            flush=True,
        )
    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port)
