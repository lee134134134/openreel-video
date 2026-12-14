#!/usr/bin/env python3
"""Tiny local recorder for an IndexTTS2 reference voice.

Serves record-voice.html and accepts the browser's raw audio upload. It has no
third-party dependencies so it can run on the host while the real model keeps
running in Docker.

Usage:
  python3 record_voice_server.py [--port 8790]
  open http://127.0.0.1:8790/
"""
from __future__ import annotations

import argparse
import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SERVICE_DIR = Path(__file__).resolve().parent
PAGE = SERVICE_DIR / "record-voice.html"
OUT_DIR = SERVICE_DIR / "samples" / "recordings"


def extension_for(content_type: str) -> str:
    kind = (content_type or "").split(";")[0].strip().lower()
    return {
        "audio/webm": ".webm",
        "audio/ogg": ".ogg",
        "audio/mp4": ".m4a",
        "audio/aac": ".aac",
        "audio/wav": ".wav",
        "audio/x-wav": ".wav",
        "audio/mpeg": ".mp3",
        "video/webm": ".webm",
    }.get(kind, ".webm")


class Handler(BaseHTTPRequestHandler):
    server_version = "IndexTTS2VoiceRecorder/1.0"

    def _send(self, status: int, body: bytes, content_type: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path in ("/", "/index.html", "/record-voice.html"):
            self._send(200, PAGE.read_bytes(), "text/html; charset=utf-8")
            return
        if self.path == "/health":
            self._send(200, b'{"ok":true}', "application/json")
            return
        self._send(404, b"not found", "text/plain; charset=utf-8")

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/upload":
            self._send(404, b"not found", "text/plain; charset=utf-8")
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            self._send(400, b"empty recording", "text/plain; charset=utf-8")
            return
        if length > 50 * 1024 * 1024:
            self._send(413, b"recording too large", "text/plain; charset=utf-8")
            return
        data = self.rfile.read(length)
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        ext = extension_for(self.headers.get("Content-Type", ""))
        name = f"voice-{time.strftime('%Y%m%d-%H%M%S')}{ext}"
        path = OUT_DIR / name
        path.write_bytes(data)
        (OUT_DIR / "latest.txt").write_text(str(path), encoding="utf-8")
        payload = json.dumps(
            {"ok": True, "path": str(path), "bytes": len(data)}, ensure_ascii=False
        ).encode("utf-8")
        self._send(200, payload, "application/json; charset=utf-8")

    def log_message(self, fmt: str, *args: object) -> None:
        print(f"[voice-recorder] {fmt % args}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8790)
    args = parser.parse_args()
    print(f"[voice-recorder] http://{args.host}:{args.port}/", flush=True)
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
