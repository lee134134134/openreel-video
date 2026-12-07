#!/usr/bin/env python3
"""Batch keyframe -> video runner.

Two engines:
  comfyui (default)  pairs adjacent keyframes, fills each pair's dynamic prompt
                     into a ComfyUI API workflow, queues it on the local ComfyUI,
                     waits for the result, downloads every clip and concatenates
                     them into one MP4 with ffmpeg.
  ffmpeg             local fallback with no models: motion-interpolates each
                     adjacent pair with ffmpeg's minterpolate, then concatenates.

The ComfyUI engine is the standalone counterpart of the server's
KeyframeAnimationService: it talks to ComfyUI's public HTTP API only (no custom
nodes, no Node server).

Prompts (the 《相邻关键帧过渡清单》 produced by the text-model stage) can be a
JSON file in any of these shapes:

  ["shot 1 -> 2 transition", "shot 2 -> 3 transition"]     # pair order
  {"01-02": "...", "02-03": "..."}                          # by pair
  {"01.png": "...", "02.png": "..."}                        # by first frame
  {"01-02": {"prompt": "...", "negative": "...", "seed": 7}}

Examples:
  python3 scripts/keyframes-to-video.py --frames-dir frames --dry-run
  python3 scripts/keyframes-to-video.py --frames-dir frames --prompts prompts.json
  python3 scripts/keyframes-to-video.py --frames-dir frames --workflow workflow_api.json \\
      --width 832 --height 480 --length 81 --fps 16
  python3 scripts/keyframes-to-video.py --frames-dir frames --engine ffmpeg \\
      --width 512 --height 512 --fps 24 --duration 4

Requires: Python 3.8+ (stdlib only), ffmpeg, and a running ComfyUI with the
models the workflow needs (see docs/local-stack.md).
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
# Inputs that select an installed model file -> where it lives / env override.
MODEL_INPUTS = {
    "ckpt_name": ("models/checkpoints", "COMFYUI_CHECKPOINT"),
    "unet_name": ("models/unet (or models/diffusion_models)", "COMFYUI_UNET"),
    "clip_name": ("models/clip (or models/text_encoders)", "COMFYUI_CLIP"),
    "clip_name1": ("models/clip (or models/text_encoders)", "COMFYUI_FLUX_CLIP1"),
    "clip_name2": ("models/clip (or models/text_encoders)", "COMFYUI_FLUX_CLIP2"),
    "clip_name3": ("models/clip (or models/text_encoders)", "COMFYUI_CLIP"),
    "vae_name": ("models/vae", "COMFYUI_VAE"),
    "lora_name": ("models/loras", "COMFYUI_LORA"),
}
TOKEN_RE = re.compile(r"^__[A-Z0-9_]+__$")
REPO_ROOT = Path(__file__).resolve().parent.parent


def log(message: str) -> None:
    print(message, flush=True)


class ComfyError(RuntimeError):
    pass


# --------------------------------------------------------------------------- #
# HTTP helpers (stdlib only)
# --------------------------------------------------------------------------- #

def http_json(url: str, payload: dict | None = None, timeout: float = 30) -> dict:
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = Request(url, data=data, headers=headers)
    try:
        with urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8") or "{}")
    except HTTPError as error:
        body = error.read().decode("utf-8", "replace")
        raise ComfyError(f"ComfyUI HTTP {error.code} ({url}): {body[:2000]}") from error
    except URLError as error:
        raise ComfyError(f"无法连接 ComfyUI ({url}): {error.reason}") from error


def http_download(url: str, destination: Path, timeout: float = 300) -> Path:
    destination.parent.mkdir(parents=True, exist_ok=True)
    try:
        with urlopen(Request(url), timeout=timeout) as response, destination.open("wb") as handle:
            shutil.copyfileobj(response, handle)
    except HTTPError as error:
        raise ComfyError(f"下载失败 HTTP {error.code}: {url}") from error
    except URLError as error:
        raise ComfyError(f"下载失败 ({url}): {error.reason}") from error
    return destination


def upload_image(base_url: str, path: Path, prefix: str) -> str:
    """POST /upload/image (multipart/form-data). Returns the LoadImage name."""
    boundary = f"----kf2v{uuid.uuid4().hex}"
    filename = f"{prefix}_{path.name}"
    content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    body = bytearray()
    for name, value in (("type", "input"), ("overwrite", "true")):
        body += f"--{boundary}\r\n".encode()
        body += f'Content-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
    body += f"--{boundary}\r\n".encode()
    body += f'Content-Disposition: form-data; name="image"; filename="{filename}"\r\n'.encode()
    body += f"Content-Type: {content_type}\r\n\r\n".encode()
    body += path.read_bytes() + b"\r\n"
    body += f"--{boundary}--\r\n".encode()

    request = Request(
        f"{base_url}/upload/image",
        data=bytes(body),
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    try:
        with urlopen(request, timeout=120) as response:
            result = json.loads(response.read().decode("utf-8"))
    except HTTPError as error:
        raise ComfyError(f"上传图片失败 HTTP {error.code}: {error.read().decode('utf-8', 'replace')[:800]}") from error
    except URLError as error:
        raise ComfyError(f"无法连接 ComfyUI: {error.reason}") from error
    name = str(result.get("name") or filename)
    subfolder = str(result.get("subfolder") or "")
    return f"{subfolder}/{name}" if subfolder else name


# --------------------------------------------------------------------------- #
# Workflow handling
# --------------------------------------------------------------------------- #

def load_json(path: Path, what: str) -> dict:
    if not path.exists():
        raise SystemExit(f"{what}不存在: {path}")
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise SystemExit(f"{what}不是合法 JSON ({path}): {error}") from error
    if not isinstance(parsed, dict) or not parsed:
        raise SystemExit(f"{what}必须是 API 格式 JSON 对象: {path}")
    return parsed


def fill_value(value, values: dict):
    if isinstance(value, str):
        exact = TOKEN_RE.match(value)
        if exact:
            key = exact.group(0)[2:-2]
            if key in values and values[key] is not None:
                return values[key]
        for key, replacement in values.items():
            if replacement is not None:
                value = value.replace(f"__{key}__", str(replacement))
        return value
    if isinstance(value, list):
        return [fill_value(item, values) for item in value]
    if isinstance(value, dict):
        return {key: fill_value(item, values) for key, item in value.items()}
    return value


def unfilled_tokens(value, found: set[str]) -> None:
    if isinstance(value, str):
        exact = TOKEN_RE.match(value)
        if exact:
            found.add(exact.group(0))
    elif isinstance(value, list):
        for item in value:
            unfilled_tokens(item, found)
    elif isinstance(value, dict):
        for item in value.values():
            unfilled_tokens(item, found)


def enum_options(spec) -> list[str] | None:
    """ComfyUI object_info enum: [["a","b"], {...}] or a bare string list."""
    if not isinstance(spec, list):
        return None
    options = spec[0] if spec and isinstance(spec[0], list) else spec
    if all(isinstance(item, str) for item in options):
        return list(options)
    return None


def resolve_models(workflow: dict, info: dict, overrides: dict[str, str]) -> tuple[dict, list[str]]:
    """Substitute models that are not installed, mirroring the server preflight."""
    warnings: list[str] = []
    missing_nodes: list[str] = []
    missing_models: list[str] = []
    resolved = {}
    for node_id, raw in workflow.items():
        node = raw if isinstance(raw, dict) else {}
        class_type = str(node.get("class_type") or "")
        spec = info.get(class_type)
        if spec is None:
            missing_nodes.append(f"节点 {node_id}: {class_type or '(unknown)'}")
            resolved[node_id] = raw
            continue
        inputs = dict(node.get("inputs") or {})
        specs = {}
        specs.update((spec.get("input") or {}).get("required") or {})
        specs.update((spec.get("input") or {}).get("optional") or {})
        for input_name, value in list(inputs.items()):
            if not isinstance(value, str):
                continue
            options = enum_options(specs.get(input_name))
            if options is None or value in options:
                continue
            requirement = MODEL_INPUTS.get(input_name)
            if requirement is None:
                continue  # sampler/scheduler/format: let ComfyUI validate the value
            override = overrides.get(input_name)
            if override:
                inputs[input_name] = override
            elif options:
                inputs[input_name] = options[0]
                warnings.append(
                    f'ComfyUI 未安装模型 "{value}" ({class_type}.{input_name})，已自动改用 "{options[0]}"'
                )
            else:
                missing_models.append(
                    f"{class_type}.{input_name}（节点 {node_id}）: 没有已安装模型，"
                    f"请把模型放入 {requirement[0]}，或设置 {requirement[1]}"
                )
        resolved[node_id] = {**node, "inputs": inputs}
    if missing_nodes:
        raise SystemExit("ComfyUI 缺少节点: " + "；".join(missing_nodes) + "。请先在 ComfyUI 安装对应插件。")
    if missing_models:
        raise SystemExit("ComfyUI 缺少模型: " + "；".join(missing_models))
    return resolved, warnings


# --------------------------------------------------------------------------- #
# Frames and prompts
# --------------------------------------------------------------------------- #

def natural_key(path: Path):
    return [int(part) if part.isdigit() else part.lower() for part in re.split(r"(\d+)", path.name)]


def collect_frames(folder: Path) -> list[Path]:
    if not folder.is_dir():
        raise SystemExit(f"关键帧目录不存在: {folder}")
    frames = sorted((p for p in folder.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTS), key=natural_key)
    if len(frames) < 2:
        raise SystemExit(f"{folder} 里至少需要 2 张关键帧图片（当前 {len(frames)} 张）")
    return frames


def load_prompts(path: Path | None) -> list | dict | None:
    if path is None:
        return None
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, (list, dict)):
        raise SystemExit(f"提示词文件必须是 JSON 数组或对象: {path}")
    return data


def prompt_for(prompts, index: int, first: Path, second: Path, fallback: str) -> dict:
    """Resolve prompt/negative/seed for one pair from any supported shape."""
    value = None
    if isinstance(prompts, list):
        if index < len(prompts):
            value = prompts[index]
    elif isinstance(prompts, dict):
        stem_a, stem_b = first.stem, second.stem
        for key in (f"{stem_a}-{stem_b}", f"{stem_a}+{stem_b}", f"{stem_a}->{stem_b}", stem_a, f"{index:02d}", str(index)):
            if key in prompts:
                value = prompts[key]
                break
    if value is None:
        return {"prompt": fallback, "negative": None, "seed": None}
    if isinstance(value, str):
        return {"prompt": value, "negative": None, "seed": None}
    if isinstance(value, dict):
        return {
            "prompt": str(value.get("prompt") or fallback),
            "negative": value.get("negative"),
            "seed": value.get("seed"),
        }
    raise SystemExit(f"第 {index + 1} 对关键帧的提示词格式不支持: {value!r}")


# --------------------------------------------------------------------------- #
# ComfyUI job execution
# --------------------------------------------------------------------------- #

def wait_for_history(base_url: str, prompt_id: str, timeout: float) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        history = http_json(f"{base_url}/history/{prompt_id}")
        entry = history.get(prompt_id)
        if entry:
            status = entry.get("status") or {}
            if status.get("status_str") == "error":
                messages = status.get("messages") or []
                raise ComfyError(f"ComfyUI 执行失败: {json.dumps(messages, ensure_ascii=False)[:2000]}")
            if status.get("completed", True) and entry.get("outputs"):
                return entry
        time.sleep(1.5)
    raise ComfyError(f"等待 ComfyUI 任务超时（{timeout:.0f}s）: {prompt_id}")


def output_files(entry: dict) -> list[dict]:
    files = []
    for node_output in (entry.get("outputs") or {}).values():
        if not isinstance(node_output, dict):
            continue
        for items in node_output.values():
            if isinstance(items, list):
                files.extend(item for item in items if isinstance(item, dict) and item.get("filename"))
    return files


def download_outputs(base_url: str, entry: dict, destination: Path) -> list[Path]:
    downloaded = []
    for index, item in enumerate(output_files(entry)):
        query = urlencode({
            "filename": item["filename"],
            "subfolder": item.get("subfolder") or "",
            "type": item.get("type") or "output",
        })
        suffix = Path(item["filename"]).suffix or ".bin"
        target = destination / f"{index:03d}_{Path(item['filename']).stem}{suffix}"
        downloaded.append(http_download(f"{base_url}/view?{query}", target))
    if not downloaded:
        raise ComfyError("ComfyUI 任务完成但没有输出文件（检查工作流是否有 Save 节点）")
    return downloaded


def run_ffmpeg(args: list[str], timeout: float = 1800) -> None:
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    except FileNotFoundError as error:
        raise SystemExit(f"找不到 ffmpeg: {args[0]}（用 --ffmpeg 指定路径或安装 ffmpeg）") from error
    if result.returncode != 0:
        raise SystemExit(f"ffmpeg 失败 (code {result.returncode}): {result.stderr[-1500:]}")


def normalize_clip(ffmpeg: str, files: list[Path], destination: Path, fps: int) -> Path:
    """Convert a ComfyUI output (video or image sequence) into a uniform H.264 MP4."""
    if not files:
        raise ComfyError("没有可转换的输出")
    is_sequence = len(files) > 1 and all(f.suffix.lower() in IMAGE_EXTS for f in files)
    if is_sequence:
        pattern = files[0].with_name(re.sub(r"-\d+(?=\.[^.]+$)", "-%04d", files[0].name))
        args = [ffmpeg, "-y", "-framerate", str(fps), "-start_number", "0", "-i", str(pattern)]
    else:
        args = [ffmpeg, "-y", "-i", str(files[0])]
    args += [
        "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "20",
        "-pix_fmt", "yuv420p", "-r", str(fps), "-movflags", "+faststart", str(destination),
    ]
    run_ffmpeg(args)
    return destination


def interpolate_segment(
    ffmpeg: str, first: Path, second: Path, destination: Path,
    width: int, height: int, fps: int, duration: float,
) -> Path:
    """Local fallback: motion-interpolate first -> second without any model."""
    list_file = destination.with_suffix(".txt")
    hold = max(0.2, duration * 0.25)
    list_file.write_text(
        f"file '{first.as_posix()}'\nduration {hold:.3f}\n"
        f"file '{second.as_posix()}'\nduration {max(0.2, duration - hold):.3f}\n"
        f"file '{second.as_posix()}'\n",
        encoding="utf-8",
    )
    filter_chain = ",".join([
        f"scale={width}:{height}:force_original_aspect_ratio=decrease",
        f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black",
        f"minterpolate=fps={fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1",
        f"fps={fps}", "format=yuv420p",
    ])
    run_ffmpeg([
        ffmpeg, "-y", "-f", "concat", "-safe", "0", "-i", str(list_file),
        "-vf", filter_chain, "-t", f"{duration:.3f}", "-an",
        "-c:v", "libx264", "-preset", "medium", "-crf", "20",
        "-movflags", "+faststart", str(destination),
    ])
    return destination


def concat_clips(ffmpeg: str, clips: list[Path], output: Path, fps: int) -> Path:
    if len(clips) == 1:
        shutil.copyfile(clips[0], output)
        return output
    list_file = output.parent / "concat.txt"
    list_file.write_text("".join(f"file '{clip.as_posix()}'\n" for clip in clips), encoding="utf-8")
    try:
        run_ffmpeg([ffmpeg, "-y", "-f", "concat", "-safe", "0", "-i", str(list_file), "-c", "copy", str(output)])
    except SystemExit:
        log("==> 无损拼接失败，改为统一重编码拼接")
        run_ffmpeg([
            ffmpeg, "-y", "-f", "concat", "-safe", "0", "-i", str(list_file),
            "-c:v", "libx264", "-preset", "medium", "-crf", "20",
            "-pix_fmt", "yuv420p", "-r", str(fps), "-movflags", "+faststart", str(output),
        ])
    return output


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #

def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="关键帧批量转视频：相邻关键帧 → ComfyUI 首尾帧渲染 → FFmpeg 拼接成片",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--frames-dir", default="frames", help="按顺序命名的关键帧目录")
    parser.add_argument("--workflow", default=str(REPO_ROOT / "apps/server/comfy-workflows/flf2v-wan.json"),
                        help="ComfyUI API 格式工作流 JSON")
    parser.add_argument("--prompts", help="相邻关键帧过渡提示词 JSON（见脚本说明）")
    parser.add_argument("--prompt", default="smooth cinematic transition, natural motion, consistent subject",
                        help="没有对应提示词时的兜底提示词")
    parser.add_argument("--negative", default="", help="默认负面提示词")
    parser.add_argument("--comfy", default=os.environ.get("COMFYUI_BASE_URL", "http://127.0.0.1:8188"),
                        help="ComfyUI 地址")
    parser.add_argument("--out", default="out/keyframes.mp4", help="最终成片路径")
    parser.add_argument("--work-dir", help="中间文件目录（默认 <out 目录>/.keyframes-work）")
    parser.add_argument("--width", type=int, default=832)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--length", type=int, default=81, help="每段帧数（Wan 系列需 4n+1）")
    parser.add_argument("--fps", type=int, default=16, help="生成与成片帧率")
    parser.add_argument("--steps", type=int, default=30)
    parser.add_argument("--cfg", type=float, default=6.0)
    parser.add_argument("--seed", type=int, default=42, help="基础 seed（每对 +1）")
    parser.add_argument("--unet", default=os.environ.get("COMFYUI_UNET"), help="覆盖工作流里的 UNET 模型名")
    parser.add_argument("--clip", default=os.environ.get("COMFYUI_CLIP"), help="覆盖工作流里的 CLIP 模型名")
    parser.add_argument("--vae", default=os.environ.get("COMFYUI_VAE"), help="覆盖工作流里的 VAE 模型名")
    parser.add_argument("--checkpoint", default=os.environ.get("COMFYUI_CHECKPOINT"), help="覆盖工作流里的 checkpoint 名")
    parser.add_argument("--engine", choices=["comfyui", "ffmpeg"], default="comfyui",
                        help="comfyui=首尾帧 AI 渲染；ffmpeg=本地插值兜底（无需模型）")
    parser.add_argument("--duration", type=float,
                        help="每段时长（秒，默认 length/fps；仅 --engine ffmpeg）")
    parser.add_argument("--ffmpeg", default=os.environ.get("FFMPEG_PATH", "ffmpeg"))
    parser.add_argument("--timeout", type=float, default=3600, help="每段渲染超时（秒）")
    parser.add_argument("--limit", type=int, help="只渲染前 N 对（调试用）")
    parser.add_argument("--resume", action="store_true", help="跳过已存在的分段 MP4")
    parser.add_argument("--dry-run", action="store_true", help="只打印配对与提示词，不调用 ComfyUI")
    parser.add_argument("--dump-workflow", help="把第一对填好的工作流写到该文件（调试用）")
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    frames_dir = Path(args.frames_dir).expanduser().resolve()
    workflow_path = Path(args.workflow).expanduser().resolve()
    frames = collect_frames(frames_dir)
    workflow = load_json(workflow_path, "ComfyUI 工作流")
    # LTX-Video latents need 8n+1 frames and 32px-multiple sizes.
    if any(isinstance(node, dict) and node.get("class_type") == "LTXVImgToVideo" for node in workflow.values()):
        length = max(9, ((args.length - 1 + 7) // 8) * 8 + 1)
        width = max(64, args.width - args.width % 32)
        height = max(64, args.height - args.height % 32)
        if (length, width, height) != (args.length, args.width, args.height):
            log(f"    LTX 约束: length {args.length}->{length} (8n+1), 尺寸 {args.width}x{args.height}->{width}x{height} (32 的倍数)")
        args.length, args.width, args.height = length, width, height
    prompts = load_prompts(Path(args.prompts).expanduser().resolve() if args.prompts else None)
    pairs = list(zip(frames, frames[1:]))
    if args.limit:
        pairs = pairs[: args.limit]

    output = Path(args.out).expanduser().resolve()
    work_dir = Path(args.work_dir).expanduser().resolve() if args.work_dir else output.parent / ".keyframes-work"
    clips_dir = work_dir / "clips"
    raw_dir = work_dir / "raw"

    log(f"==> {len(frames)} 张关键帧 -> {len(pairs)} 段过渡")
    log(f"    工作流: {workflow_path}")
    log(f"    成片:   {output}")
    if args.dry_run:
        for index, (first, second) in enumerate(pairs):
            resolved = prompt_for(prompts, index, first, second, args.prompt)
            log(f"    [{index + 1:02d}] {first.name} -> {second.name}  {resolved['prompt'][:100]}")
        log("==> dry-run：未调用 ComfyUI")
        return 0

    if args.engine == "ffmpeg":
        duration = args.duration or args.length / max(1, args.fps)
        width, height = args.width - args.width % 2, args.height - args.height % 2
        clips_dir.mkdir(parents=True, exist_ok=True)
        clips: list[Path] = []
        for index, (first, second) in enumerate(pairs):
            clip_path = clips_dir / f"{index + 1:03d}_{first.stem}-{second.stem}.mp4"
            if args.resume and clip_path.exists() and clip_path.stat().st_size > 0:
                log(f"==> [{index + 1}/{len(pairs)}] 复用已有分段 {clip_path.name}")
            else:
                log(f"==> [{index + 1}/{len(pairs)}] {first.name} -> {second.name}  插值 {duration:.2f}s")
                interpolate_segment(args.ffmpeg, first, second, clip_path, width, height, args.fps, duration)
                log(f"    完成: {clip_path}")
            clips.append(clip_path)
        output.parent.mkdir(parents=True, exist_ok=True)
        concat_clips(args.ffmpeg, clips, output, args.fps)
        log(f"==> 成片: {output} ({output.stat().st_size / 1024 / 1024:.1f} MB)")
        return 0

    comfy = args.comfy.rstrip("/")
    # Health check and model preflight happen once, before any rendering.
    stats = http_json(f"{comfy}/system_stats")
    log(f"==> ComfyUI 在线: {stats.get('system', {}).get('comfyui_version', 'unknown')}")
    info = http_json(f"{comfy}/object_info")
    overrides = {
        key: value for key, value in {
            "unet_name": args.unet, "clip_name": args.clip, "vae_name": args.vae, "ckpt_name": args.checkpoint,
        }.items() if value
    }

    work_dir.mkdir(parents=True, exist_ok=True)
    clips_dir.mkdir(parents=True, exist_ok=True)
    raw_dir.mkdir(parents=True, exist_ok=True)
    prefix = f"kf2v_{int(time.time())}"
    uploaded: dict[Path, str] = {}
    seen_warnings: set[str] = set()
    clips: list[Path] = []

    for index, (first, second) in enumerate(pairs):
        clip_path = clips_dir / f"{index + 1:03d}_{first.stem}-{second.stem}.mp4"
        if args.resume and clip_path.exists() and clip_path.stat().st_size > 0:
            log(f"==> [{index + 1}/{len(pairs)}] 复用已有分段 {clip_path.name}")
            clips.append(clip_path)
            continue

        resolved = prompt_for(prompts, index, first, second, args.prompt)
        negative = resolved["negative"] if resolved["negative"] is not None else args.negative
        seed = resolved["seed"] if resolved["seed"] is not None else args.seed + index
        for frame in (first, second):
            if frame not in uploaded:
                uploaded[frame] = upload_image(comfy, frame, prefix)
        values = {
            "PROMPT": resolved["prompt"], "NEGATIVE": negative,
            "WIDTH": args.width - args.width % 8, "HEIGHT": args.height - args.height % 8,
            "FRAMES": args.length, "FPS": args.fps, "SEED": seed,
            "STEPS": args.steps, "CFG": args.cfg,
            "FIRST_FRAME": uploaded[first], "LAST_FRAME": uploaded[second],
            "PREFIX": f"{prefix}_{index + 1:03d}",
            "UNET": args.unet, "CLIP": args.clip, "VAE": args.vae, "CHECKPOINT": args.checkpoint,
        }
        filled = fill_value(workflow, values)
        # Model placeholders (__UNET__/__CLIP__/__VAE__...) may stay unfilled on
        # purpose: resolve_models replaces them with an installed model.
        filled, warnings = resolve_models(filled, info, overrides)
        leftover: set[str] = set()
        unfilled_tokens(filled, leftover)
        if leftover:
            raise SystemExit(f"工作流里还有未填的占位符: {', '.join(sorted(leftover))}。用对应参数提供值或修改模板。")
        for warning in warnings:
            if warning not in seen_warnings:
                seen_warnings.add(warning)
                log(f"    ! {warning}")
        if args.dump_workflow and index == 0:
            Path(args.dump_workflow).write_text(json.dumps(filled, ensure_ascii=False, indent=2), encoding="utf-8")

        log(f"==> [{index + 1}/{len(pairs)}] {first.name} -> {second.name}  seed={seed}")
        queued = http_json(f"{comfy}/prompt", {"prompt": filled, "client_id": f"kf2v-{uuid.uuid4()}"})
        prompt_id = queued.get("prompt_id")
        if not prompt_id:
            raise ComfyError(f"ComfyUI 未返回 prompt_id: {json.dumps(queued, ensure_ascii=False)[:1500]}")
        entry = wait_for_history(comfy, prompt_id, args.timeout)
        raw_files = download_outputs(comfy, entry, raw_dir / f"{index + 1:03d}")
        normalize_clip(args.ffmpeg, raw_files, clip_path, args.fps)
        clips.append(clip_path)
        log(f"    完成: {clip_path}")

    if not clips:
        raise SystemExit("没有生成任何分段")
    output.parent.mkdir(parents=True, exist_ok=True)
    concat_clips(args.ffmpeg, clips, output, args.fps)
    log(f"==> 成片: {output} ({output.stat().st_size / 1024 / 1024:.1f} MB)")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(130)
    except ComfyError as error:
        print(f"错误: {error}", file=sys.stderr)
        sys.exit(1)
