#!/usr/bin/env python3
"""Optional MediaPipe mouth-motion scorer.
Returns ok:false when MediaPipe solutions API/model is unavailable so callers can fallback.
No model downloads are performed.
"""
import json, sys

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "usage: mediapipe-mouth-score.py <video>"}))
        return 2
    video = sys.argv[1]
    try:
        import cv2  # noqa
        import mediapipe as mp
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"import failed: {e}"}))
        return 0
    # mediapipe>=0.10 removed solutions; tasks API needs a local model file.
    if not hasattr(mp, "solutions"):
        print(json.dumps({"ok": False, "error": f"mediapipe {getattr(mp,'__version__','?')} has no solutions API; tasks model not bundled (no-download policy)"}))
        return 0
    # Legacy solutions path (kept for older installs)
    cap = cv2.VideoCapture(video)
    if not cap.isOpened():
        print(json.dumps({"ok": False, "error": f"cannot open {video}"}))
        return 1
    mp_face_mesh = mp.solutions.face_mesh
    UPPER_INNER, LOWER_INNER, LEFT_MOUTH, RIGHT_MOUTH = 13, 14, 78, 308
    ratios = []
    frames = 0
    detected = 0
    with mp_face_mesh.FaceMesh(static_image_mode=False, max_num_faces=1, refine_landmarks=True,
                               min_detection_confidence=0.5, min_tracking_confidence=0.5) as mesh:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            frames += 1
            if frames % 3 != 0:
                continue
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            res = mesh.process(rgb)
            if not res.multi_face_landmarks:
                continue
            lm = res.multi_face_landmarks[0].landmark
            upper, lower, left, right = lm[UPPER_INNER], lm[LOWER_INNER], lm[LEFT_MOUTH], lm[RIGHT_MOUTH]
            mouth_w = ((right.x - left.x) ** 2 + (right.y - left.y) ** 2) ** 0.5
            mouth_h = ((lower.x - upper.x) ** 2 + (lower.y - upper.y) ** 2) ** 0.5
            if mouth_w > 1e-6:
                ratios.append(mouth_h / mouth_w)
                detected += 1
    cap.release()
    if not ratios:
        print(json.dumps({"ok": False, "error": "no face landmarks detected", "frames": frames, "detected": detected}))
        return 0
    mean = sum(ratios) / len(ratios)
    mx, mn = max(ratios), min(ratios)
    dyn = mx - mn
    var = sum((r - mean) ** 2 for r in ratios) / len(ratios)
    print(json.dumps({"ok": True, "frames": frames, "samples": len(ratios), "detected": detected,
        "mouthOpenRatioMean": round(mean, 5), "mouthOpenRatioMin": round(mn, 5), "mouthOpenRatioMax": round(mx, 5),
        "mouthOpenRatioRange": round(dyn, 5), "mouthOpenRatioVar": round(var, 6),
        "mouthMoving": dyn >= 0.03 or var >= 0.00015}))
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
