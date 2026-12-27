#!/usr/bin/env python3
"""Lightweight audio/video motion-envelope sync estimate using ffmpeg + stdlib.

This is a screening heuristic, not SyncNet: it correlates lower-face pixel motion
with speech RMS and reports a confidence score. It does not identify a speaker.
"""
import array
import json
import math
import os
import subprocess
import sys

FPS = 10
WINDOW_SAMPLES = 100  # 100 ms at 1 kHz
WIDTH, HEIGHT = 96, 32


def _pearson(left, right):
    n = min(len(left), len(right))
    if n < 20:
        return None
    left = left[:n]
    right = right[:n]
    lm = sum(left) / n
    rm = sum(right) / n
    lv = sum((x - lm) ** 2 for x in left)
    rv = sum((x - rm) ** 2 for x in right)
    if lv < 1e-12 or rv < 1e-12:
        return None
    return sum((left[i] - lm) * (right[i] - rm) for i in range(n)) / math.sqrt(lv * rv)


def score_sync_signals(audio_rms, visual_motion, sample_rate=FPS, max_offset_seconds=1.0):
    """Return best lag; positive offset means visible motion trails audio."""
    n = min(len(audio_rms), len(visual_motion))
    if n < 20 or sample_rate <= 0:
        return {"ok": False, "reason": "insufficient samples"}
    audio_rms = list(audio_rms[:n])
    visual_motion = list(visual_motion[:n])
    max_lag = min(int(round(max_offset_seconds * sample_rate)), n - 20)
    best = None
    for lag in range(-max_lag, max_lag + 1):
        if lag > 0:
            a, v = audio_rms[:-lag], visual_motion[lag:]
        elif lag < 0:
            a, v = audio_rms[-lag:], visual_motion[:lag]
        else:
            a, v = audio_rms, visual_motion
        corr = _pearson(a, v)
        if corr is not None and (best is None or corr > best["correlation"]):
            best = {"lagSamples": lag, "correlation": corr}
    if best is None:
        return {"ok": False, "reason": "signals have insufficient variation"}
    return {
        "ok": True,
        "offsetMs": int(round(best["lagSamples"] * 1000 / sample_rate)),
        "confidence": round(max(0.0, min(1.0, best["correlation"])), 4),
        "method": "ffmpeg-lower-face-motion-vs-audio-rms",
        "sampleRateHz": sample_rate,
        "samples": n,
    }


def _run(args):
    command = [os.environ.get("FFMPEG_PATH") or "ffmpeg", *args[1:]]
    return subprocess.run(command, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180).stdout


def measure(video_path, audio_path):
    frames = _run([
        "ffmpeg", "-v", "error", "-i", video_path, "-map", "0:v:0",
        "-vf", "fps=10,scale=160:90,crop=96:32:32:50,format=gray",
        "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
    ])
    frame_bytes = WIDTH * HEIGHT
    frame_count = len(frames) // frame_bytes
    motions = []
    previous = None
    for idx in range(frame_count):
        frame = frames[idx * frame_bytes:(idx + 1) * frame_bytes]
        if previous is not None:
            motions.append(sum(abs(a - b) for a, b in zip(frame, previous)) / (frame_bytes * 255))
        previous = frame

    raw_audio = _run([
        "ffmpeg", "-v", "error", "-i", audio_path, "-map", "0:a:0",
        "-ac", "1", "-ar", "1000", "-f", "f32le", "pipe:1",
    ])
    samples = array.array("f")
    samples.frombytes(raw_audio[:len(raw_audio) - (len(raw_audio) % 4)])
    rms = []
    for start in range(0, len(samples) - WINDOW_SAMPLES + 1, WINDOW_SAMPLES):
        chunk = samples[start:start + WINDOW_SAMPLES]
        rms.append(math.sqrt(sum(float(x) * float(x) for x in chunk) / len(chunk)))
    # Motion starts at the second video frame; discard the first audio window so
    # the two 100 ms envelopes have the same nominal time origin.
    return score_sync_signals(rms[1:], motions, FPS)


def main(argv):
    if len(argv) != 3:
        print(json.dumps({"ok": False, "reason": "usage: lipsync_sync_score.py <video> <audio>"}))
        return 2
    try:
        print(json.dumps(measure(argv[1], argv[2])))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "reason": str(exc)[:240]}))
        return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
