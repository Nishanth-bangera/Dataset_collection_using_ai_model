"""Streaming split and experimental landmark-motion classification helpers."""

from __future__ import annotations

import json
from pathlib import Path

import cv2
import numpy as np

MOVEMENTS = ("Front", "Left", "Right", "Up", "Down")


def classify_clip(path: Path) -> tuple[str, float, dict]:
    """Experimental visual classifier using face-box motion; not a trained model."""
    capture = cv2.VideoCapture(str(path))
    if not capture.isOpened():
        return "Unclassified", 0.0, {"error": "clip could not be decoded"}
    previous = None
    motion_vectors = []
    frame_count = 0
    while True:
        ok, frame = capture.read()
        if not ok:
            break
        frame_count += 1
        gray = cv2.resize(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), (160, 120))
        if previous is not None:
            flow = cv2.calcOpticalFlowFarneback(previous, gray, None, 0.5, 2, 15, 2, 5, 1.1, 0)
            # Focus on central motion and subtract background camera motion.
            center = flow[24:96, 32:128]
            background = np.concatenate((flow[:20].reshape(-1, 2), flow[100:].reshape(-1, 2),
                                         flow[:, :28].reshape(-1, 2), flow[:, 132:].reshape(-1, 2)))
            local = np.median(center.reshape(-1, 2), axis=0) - np.median(background, axis=0)
            motion_vectors.append(local)
        previous = gray
    capture.release()
    if len(motion_vectors) < 2:
        return "Unclassified", 0.0, {"frames": frame_count, "motion_frames": len(motion_vectors)}

    dx, dy = np.median(np.asarray(motion_vectors), axis=0)
    magnitude = float(np.hypot(dx, dy))
    if magnitude < 0.12:
        predicted = "Front"
        strength = max(0.0, 1.0 - magnitude / 0.12)
    elif abs(dx) >= abs(dy):
        predicted = "Left" if dx < 0 else "Right"
        strength = min(1.0, abs(dx) / 0.12)
    else:
        predicted = "Up" if dy < 0 else "Down"
        strength = min(1.0, abs(dy) / 0.12)
    confidence = float(strength)
    if confidence < 0.55:
        predicted = "Unclassified"
    return predicted, confidence, {"frames": frame_count, "motion_frames": len(motion_vectors),
                                   "motion_dx": float(dx), "motion_dy": float(dy)}


def split_and_classify(source: Path, intervals: list[dict], output_dir: Path, session_id: str) -> list[dict]:
    """Split only timestamped movement windows and classify every emitted clip."""
    capture = cv2.VideoCapture(str(source))
    if not capture.isOpened():
        raise ValueError("Uploaded video cannot be decoded")
    fps = capture.get(cv2.CAP_PROP_FPS)
    width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT))
    frame_count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT))
    duration = frame_count / fps if fps > 0 else 0
    if not fps or not width or not height or not duration:
        capture.release()
        raise ValueError("Video metadata is invalid")
    labels = [interval.get("movement") for interval in intervals]
    if len(labels) != len(MOVEMENTS) or set(labels) != set(MOVEMENTS):
        capture.release()
        raise ValueError("Exactly one interval for each of the five movements is required")
    output_dir.mkdir(parents=True, exist_ok=True)
    results = []
    for index, interval in enumerate(intervals, 1):
        label = interval.get("movement")
        start = float(interval.get("start_seconds", -1))
        end = float(interval.get("end_seconds", -1))
        if label not in MOVEMENTS or start < 0 or end <= start or end > duration + 0.1:
            capture.release()
            raise ValueError(f"Invalid timestamp interval for {label}")
        safe_session = "".join(char for char in session_id if char.isalnum())[:36]
        filename = f"clip_{safe_session}_{index:02d}.mp4"
        temp_path = output_dir / (filename + ".partial.mp4")
        writer = cv2.VideoWriter(str(temp_path), cv2.VideoWriter_fourcc(*"mp4v"), fps, (width, height))
        capture.set(cv2.CAP_PROP_POS_MSEC, start * 1000)
        while capture.get(cv2.CAP_PROP_POS_MSEC) < end * 1000:
            ok, frame = capture.read()
            if not ok:
                break
            writer.write(frame)
        writer.release()
        if not temp_path.exists() or temp_path.stat().st_size == 0:
            temp_path.unlink(missing_ok=True)
            capture.release()
            raise ValueError(f"No decodable frames found in {label} movement interval")
        clip_path = output_dir / filename
        temp_path.replace(clip_path)
        predicted, confidence, features = classify_clip(clip_path)
        results.append({
            "clip_path": str(clip_path), "filename": filename,
            "expected_movement": label, "predicted_movement": predicted,
            "confidence": confidence, "start_seconds": start,
            "end_seconds": end, "features": features,
        })
    capture.release()
    (output_dir / "clips.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    return results
