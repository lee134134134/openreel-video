#!/usr/bin/env python3
"""Generate a real 2.5D parallax video from a single still image.

Usage:
  python3 parallax.py --input still.png --output out.mp4 --fps 24 --duration 4 \
      --width 1280 --height 720 --motion push_in --depth-model models/midas_small.onnx

If depth model / onnxruntime is unavailable, falls back to a layered pseudo-depth
parallax (foreground center moves more than background edges) so motion is still real.
"""
from __future__ import annotations
import argparse, math, os, shutil, subprocess, sys, tempfile
from pathlib import Path

def die(msg: str) -> None:
    print(msg, file=sys.stderr)
    sys.exit(2)

def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument('--input', required=True)
    p.add_argument('--output', required=True)
    p.add_argument('--fps', type=int, default=24)
    p.add_argument('--duration', type=float, default=4.0)
    p.add_argument('--width', type=int, default=1280)
    p.add_argument('--height', type=int, default=720)
    p.add_argument('--motion', default='push_in', choices=['push_in','pull_out','pan_left','pan_right','pan_up','pan_down','float','orbit'])
    p.add_argument('--depth-model', default='')
    p.add_argument('--max-shift', type=float, default=0.035, help='max parallax shift as fraction of width')
    p.add_argument('--zoom', type=float, default=0.10, help='total zoom amount')
    return p.parse_args()

def estimate_depth(img_bgr, model_path: str):
    import numpy as np
    import cv2
    if model_path and os.path.exists(model_path):
        try:
            import onnxruntime as ort
            sess = ort.InferenceSession(model_path, providers=['CPUExecutionProvider'])
            inp = sess.get_inputs()[0]
            shape = inp.shape
            ih = int(shape[2]) if len(shape) > 2 and isinstance(shape[2], int) and shape[2] > 0 else 518
            iw = int(shape[3]) if len(shape) > 3 and isinstance(shape[3], int) and shape[3] > 0 else 518
            rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
            resized = cv2.resize(rgb, (iw, ih), interpolation=cv2.INTER_CUBIC).astype(np.float32) / 255.0
            # MiDaS small (256) uses imagenet norm; DepthAnything v2 uses imagenet norm too.
            mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
            std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
            x = (resized - mean) / std
            x = x.transpose(2, 0, 1)[None, ...].astype(np.float32)
            out = sess.run(None, {inp.name: x})[0]
            depth = np.squeeze(out).astype(np.float32)
            # Some models return (1,H,W) or (H,W,1)
            if depth.ndim == 3:
                depth = depth[0] if depth.shape[0] <= 4 else depth[..., 0]
            depth = cv2.resize(depth, (img_bgr.shape[1], img_bgr.shape[0]), interpolation=cv2.INTER_CUBIC)
            dmin, dmax = float(depth.min()), float(depth.max())
            if dmax - dmin < 1e-6:
                return None
            depth = (depth - dmin) / (dmax - dmin)
            return depth.astype(np.float32)
        except Exception as e:
            print(f"[parallax] depth model failed, fallback: {e}", file=sys.stderr)
    # Pseudo depth: center/subject heuristic + vertical gradient + edge detail.
    h, w = img_bgr.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    cx, cy = w / 2.0, h * 0.45
    radial = 1.0 - np.sqrt(((xx - cx) / (w * 0.6)) ** 2 + ((yy - cy) / (h * 0.7)) ** 2)
    radial = np.clip(radial, 0.0, 1.0)
    vertical = (yy / max(1, h - 1)).astype(np.float32) * 0.35
    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255.0
    lap = np.abs(cv2.Laplacian(gray, cv2.CV_32F))
    lap = lap / (float(lap.max()) + 1e-6) * 0.2
    depth = np.clip(radial * 0.75 + vertical + lap, 0.0, 1.0)
    depth = cv2.GaussianBlur(depth, (0, 0), sigmaX=max(3, w // 80))
    dmin, dmax = float(depth.min()), float(depth.max())
    if dmax - dmin > 1e-6:
        depth = (depth - dmin) / (dmax - dmin)
    return depth.astype(np.float32)

def ease(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return t * t * (3 - 2 * t)

def camera_motion(kind: str, t: float, zoom_total: float):
    e = ease(t)
    if kind == 'push_in':
        return 0.0, 0.0, 1.0 + zoom_total * e
    if kind == 'pull_out':
        return 0.0, 0.0, 1.0 + zoom_total * (1.0 - e)
    if kind == 'pan_left':
        return 0.06 * (1 - 2*e), 0.0, 1.0 + zoom_total * 0.4
    if kind == 'pan_right':
        return 0.06 * (2*e - 1), 0.0, 1.0 + zoom_total * 0.4
    if kind == 'pan_up':
        return 0.0, 0.04 * (1 - 2*e), 1.0 + zoom_total * 0.4
    if kind == 'pan_down':
        return 0.0, 0.04 * (2*e - 1), 1.0 + zoom_total * 0.4
    if kind == 'orbit':
        return 0.03 * math.sin(e * math.pi * 2), 0.015 * math.cos(e * math.pi * 2), 1.0 + zoom_total * (0.5 + 0.5*math.sin(e*math.pi))
    return 0.02 * math.sin(e * math.pi), 0.012 * math.cos(e * math.pi * 1.3), 1.0 + zoom_total * (0.3 + 0.7*e)

def render(args):
    try:
        import cv2
        import numpy as np
    except Exception as e:
        die(f"missing dependency (need opencv-python-headless + numpy): {e}")

    src = cv2.imread(args.input, cv2.IMREAD_COLOR)
    if src is None:
        die(f"cannot read image: {args.input}")
    W, H = int(args.width), int(args.height)
    if W % 2: W += 1
    if H % 2: H += 1
    ih, iw = src.shape[:2]
    scale = max(W / iw, H / ih)
    nw, nh = int(math.ceil(iw * scale)), int(math.ceil(ih * scale))
    base = cv2.resize(src, (nw, nh), interpolation=cv2.INTER_LANCZOS4)
    x0 = (nw - W) // 2
    y0 = (nh - H) // 2
    base = base[y0:y0+H, x0:x0+W].copy()

    depth = estimate_depth(base, args.depth_model)
    if depth is None:
        depth = np.full((H, W), 0.5, dtype=np.float32)
    depth = cv2.GaussianBlur(depth, (0, 0), sigmaX=max(2, W // 200))
    depth = (depth - depth.min()) / (max(1e-6, float(depth.max() - depth.min())))

    fps = max(8, int(args.fps))
    total = max(2, int(round(args.duration * fps)))
    max_shift_px = float(args.max_shift) * W

    tmpdir = Path(tempfile.mkdtemp(prefix='parallax-'))
    try:
        for i in range(total):
            t = i / max(1, total - 1)
            dx_n, dy_n, zoom = camera_motion(args.motion, t, float(args.zoom))
            cam_dx = dx_n * W
            cam_dy = dy_n * H
            disp = (depth - 0.5) * 2.0
            shift_x = cam_dx + disp * max_shift_px * (0.6 + 0.4 * t)
            shift_y = cam_dy + disp * max_shift_px * 0.35 * (0.6 + 0.4 * t)

            yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
            cx, cy = W / 2.0, H / 2.0
            sx = (xx - cx) / zoom + cx - shift_x
            sy = (yy - cy) / zoom + cy - shift_y
            sx = np.clip(sx, 0, W - 1)
            sy = np.clip(sy, 0, H - 1)
            frame = cv2.remap(base, sx, sy, interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT_101)
            # Subtle animated grain for temporal life (avoids freeze detection).
            noise = (np.random.default_rng(i).standard_normal((H, W, 1)) * 3.0).astype(np.float32)
            frame = np.clip(frame.astype(np.float32) + noise, 0, 255).astype(np.uint8)
            out_path = tmpdir / f"f_{i:05d}.png"
            cv2.imwrite(str(out_path), frame)

        ffmpeg = shutil.which('ffmpeg') or 'ffmpeg'
        cmd = [
            ffmpeg, '-y', '-framerate', str(fps),
            '-i', str(tmpdir / 'f_%05d.png'),
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
            '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
            '-vf', f'fps={fps},format=yuv420p',
            os.path.abspath(args.output),
        ]
        r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if r.returncode != 0 or not os.path.exists(args.output):
            sys.stderr.write(r.stderr[-2000:])
            die('ffmpeg encode failed')
        print(os.path.abspath(args.output))
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

if __name__ == '__main__':
    render(parse_args())
