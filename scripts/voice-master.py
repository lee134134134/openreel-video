#!/usr/bin/env python3
"""Master a TTS voice track toward a more human sound.

Pipeline (each step optional / measurable):
  1. EQ      rumble cut, boxiness cut, presence lift, air shelf
  2. breaths a soft inhale at the end of every detected pause (the most
             obvious "AI tell": synthesized speech never breathes)
  3. room    very short early reflections, so the voice is not "in a vacuum"
  4. loudness two-pass *linear* normalization: keeps the dynamics instead of
             pumping them flat (the opposite of one-pass loudnorm)

Usage:
  python3 scripts/voice-master.py input.(wav|mp3) [output]
  python3 scripts/voice-master.py in.mp3 out.mp3 --no-breaths
  python3 scripts/voice-master.py in.mp3 --breath-db -22 --target-i -16

Defaults: output = <input>.mastered.<ext>, breaths on at -26 dBFS peak,
loudness target -16 LUFS / true peak -1.5 dBTP.
Needs ffmpeg/ffprobe on PATH.
"""

import json
import os
import re
import subprocess
import sys
import tempfile

SR = 48000


def run(cmd: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True)


def ffmpeg(args: list[str]) -> None:
    proc = run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args])
    if proc.returncode != 0:
        sys.exit(f"ffmpeg failed:\n{proc.stderr.strip()}")


def probe_duration(path: str) -> float:
    proc = run([
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=nw=1:nk=1", path,
    ])
    return float(proc.stdout.strip() or 0)


def detect_pauses(path: str, noise_db: int = -35, min_dur: float = 0.3) -> list[tuple[float, float]]:
    """Return (start, end) of internal silences, skipping lead-in/lead-out."""
    proc = run([
        "ffmpeg", "-hide_banner", "-nostats", "-i", path,
        "-af", f"silencedetect=noise={noise_db}dB:d={min_dur}", "-f", "null", "-",
    ])
    text = proc.stderr
    starts = [float(m) for m in re.findall(r"silence_start: ([0-9.]+)", text)]
    ends = [float(m) for m in re.findall(r"silence_end: ([0-9.]+)", text)]
    dur = probe_duration(path)
    pauses = []
    for start, end in zip(starts, ends):
        if start < 0.3 or end > dur - 0.3:
            continue  # do not breathe before the first word or after the last
        pauses.append((start, end))
    return pauses


def measure_loudness(path: str, target_i: float, target_tp: float, target_lra: float) -> dict:
    proc = run([
        "ffmpeg", "-hide_banner", "-nostats", "-i", path,
        "-af", f"loudnorm=I={target_i}:TP={target_tp}:LRA={target_lra}:print_format=json",
        "-f", "null", "-",
    ])
    block = proc.stderr[proc.stderr.rfind("{"):proc.stderr.rfind("}") + 1]
    return json.loads(block)


def main() -> None:
    args = sys.argv[1:]
    if not args or args[0] in ("-h", "--help"):
        print(__doc__)
        return
    src = args[0]
    if not os.path.isfile(src):
        sys.exit(f"input not found: {src}")

    opts = {"breaths": True, "breath_db": -26.0, "target_i": -16.0,
            "target_tp": -1.5, "target_lra": 11.0}
    rest = args[1:]
    out = None
    if rest and not rest[0].startswith("--"):
        out = rest.pop(0)
    while rest:
        key = rest.pop(0)
        if key == "--no-breaths":
            opts["breaths"] = False
        elif key == "--breath-db" and rest:
            opts["breath_db"] = float(rest.pop(0))
        elif key == "--target-i" and rest:
            opts["target_i"] = float(rest.pop(0))
        else:
            sys.exit(f"unknown option: {key}")

    if out is None:
        stem, ext = os.path.splitext(src)
        out = f"{stem}.mastered{ext or '.wav'}"

    pauses = detect_pauses(src) if opts["breaths"] else []
    print(f"input      : {src} ({probe_duration(src):.2f}s)")
    print(f"pauses     : {len(pauses)} internal pause(s) >= 0.3s")

    inputs = ["-i", src]
    filters = [
        f"[0:a]aformat=sample_fmts=fltp:sample_rates={SR}:channel_layouts=mono,"
        "highpass=f=70,"
        "equalizer=f=300:t=q:w=1.2:g=-1.5,"
        "equalizer=f=3400:t=q:w=1.4:g=1.2,"
        "treble=g=1.2:f=7000,"
        "lowpass=f=15500[main]"
    ]
    mix_labels = ["[main]"]
    gain = 10 ** (opts["breath_db"] / 20)
    for i, (_start, end) in enumerate(pauses, start=1):
        at_ms = max(0, int((end - 0.12) * 1000))
        inputs += ["-f", "lavfi", "-t", "0.42", "-i",
                   f"anoisesrc=color=pink:amplitude=1:sample_rate={SR}"]
        filters.append(
            f"[{i}:a]aformat=sample_fmts=fltp:sample_rates={SR}:channel_layouts=mono,"
            "highpass=f=500,lowpass=f=4200,"
            f"volume={gain:.4f},"
            "afade=t=in:d=0.16,afade=t=out:st=0.22:d=0.20,"
            f"adelay={at_ms}:all=1[b{i}]"
        )
        mix_labels.append(f"[b{i}]")

    if len(mix_labels) > 1:
        filters.append(
            "".join(mix_labels) + f"amix=inputs={len(mix_labels)}:normalize=0:duration=first[mixed]"
        )
        last = "[mixed]"
    else:
        last = "[main]"

    # Subtle early reflections: 13/29 ms at -26/-32 dB. Enough to leave the
    # anechoic chamber, far from an audible echo.
    filters.append(f"{last}aecho=0.6:0.35:13|29:0.05|0.025[room]")

    with tempfile.TemporaryDirectory() as tmp:
        pre = os.path.join(tmp, "pre.wav")
        ffmpeg([*inputs, "-filter_complex", ";".join(filters),
                "-map", "[room]", "-ar", str(SR), "-ac", "1", "-c:a", "pcm_s16le", pre])

        m = measure_loudness(pre, opts["target_i"], opts["target_tp"], opts["target_lra"])
        # Linear gain, but never so much that the true-peak headroom is gone:
        # a very quiet source (e.g. a phone recording) would otherwise be
        # slammed into the limiter and audibly distorted.
        gain_i = opts["target_i"] - float(m["input_i"])
        gain_tp = opts["target_tp"] - float(m["input_tp"])
        gain = min(gain_i, gain_tp)
        codec = ["-c:a", "libmp3lame", "-b:a", "192k"] if out.lower().endswith(".mp3") \
            else ["-c:a", "pcm_s16le"]
        ffmpeg([
            "-i", pre,
            # level=0: alimiter auto-levels the output back to 0 dBFS by
            # default, which would undo the headroom we just preserved.
            "-af", f"volume={gain:.2f}dB,alimiter=limit=0.84:level=0",
            "-ar", str(SR), "-ac", "1", *codec, out,
        ])

    print(f"breaths in : {len(pauses)} @ {opts['breath_db']:.0f} dBFS peak")
    print(f"pre-master : I {m['input_i']} LUFS, TP {m['input_tp']} dB, LRA {m['input_lra']} LU")
    print(f"gain       : {gain:+.1f} dB (loudness would allow {gain_i:+.1f}, "
          f"true-peak headroom {gain_tp:+.1f})")
    print(f"output     : {out} (target I {opts['target_i']:.0f} LUFS, LRA preserved)")


if __name__ == "__main__":
    main()
