"""Extract 100 to 500 evenly spaced JPG frames from each dataset video.

Run from the project root with ``python extract_dataset_frames.py``. Frames
are saved as ``dataset/real/<USN>/`` (up to ``frame_500.jpg``).
After a successful extraction, ``(S)`` is added to the source video filename
so later runs skip it (for example, ``4SN24EC029(S).webm``).
"""

from pathlib import Path
import shutil
import tempfile

import cv2


MIN_FRAME_COUNT = 100
MAX_FRAME_COUNT = 500
VIDEO_SUFFIXES = {".webm", ".mp4", ".avi", ".mov", ".mkv"}
PROJECT_DIR = Path(__file__).resolve().parent
DATASET_DIR = PROJECT_DIR / "dataset"
REAL_DIR = DATASET_DIR / "real"


def extract_frames(video_path: Path, output_dir: Path) -> int:
    capture = cv2.VideoCapture(str(video_path))
    if not capture.isOpened():
        raise RuntimeError(f"Could not open video: {video_path.name}")

    try:
        # Decode once to get an accurate frame count; WebM metadata can be wrong.
        total_frames = 0
        while True:
            ok, _ = capture.read()
            if not ok:
                break
            total_frames += 1

        if total_frames < MIN_FRAME_COUNT:
            raise RuntimeError(
                f"Only {total_frames} decodable frames; at least {MIN_FRAME_COUNT} are required."
            )
        sample_count = min(total_frames, MAX_FRAME_COUNT)

        capture.release()
        capture = cv2.VideoCapture(str(video_path))
        if not capture.isOpened():
            raise RuntimeError(f"Could not reopen video: {video_path.name}")

        output_dir.mkdir(parents=True, exist_ok=True)
        target_indices = {
            round(number * (total_frames - 1) / (sample_count - 1)): number
            for number in range(sample_count)
        }
        for frame_index in range(total_frames):
            ok, frame = capture.read()
            if not ok:
                raise RuntimeError(f"Could not read frame {frame_index} from the video.")
            number = target_indices.get(frame_index)
            if number is not None:
                image_path = output_dir / f"frame_{number + 1:03d}.jpg"
                if not cv2.imwrite(str(image_path), frame):
                    raise RuntimeError(f"Could not save image: {image_path}")
        return sample_count
    finally:
        capture.release()


def marked_video_path(video_path: Path) -> Path:
    return video_path.with_name(f"{video_path.stem}(S){video_path.suffix}")


def main() -> None:
    if not DATASET_DIR.is_dir():
        print(f"Dataset folder not found: {DATASET_DIR}")
        return

    videos = sorted(
        path for path in DATASET_DIR.iterdir()
        if path.is_file() and path.suffix.lower() in VIDEO_SUFFIXES
    )
    if not videos:
        print(f"No video files found directly inside {DATASET_DIR}")
        return

    pending = [video for video in videos if not video.stem.endswith("(S)")]
    if not pending:
        print("All dataset videos are already marked (S); nothing to extract.")
        return

    print(f"Found {len(videos)} videos; {len(videos) - len(pending)} already marked (S).")
    for video_path in pending:
        # Ignore the completion marker when deriving the student's USN.
        usn = video_path.stem
        output_dir = REAL_DIR / usn
        existing_images = list(output_dir.glob("frame_*.jpg")) if output_dir.is_dir() else []
        marked_path = marked_video_path(video_path)
        if marked_path.exists():
            print(f"Skipped {video_path.name}; {marked_path.name} already exists.")
            continue

        # Existing output with a valid extracted image count also counts as
        # done, so it can be marked without extracting a second time.
        if MIN_FRAME_COUNT <= len(existing_images) <= MAX_FRAME_COUNT:
            video_path.rename(marked_path)
            print(
                f"Found {len(existing_images)} existing images for {usn}; "
                f"marked video as {marked_path.name}"
            )
            continue

        if existing_images:
            answer = input(
                f"{output_dir} already contains {len(existing_images)} frame image(s). "
                "Replace them? [y/N]: "
            ).strip().lower()
            if answer != "y":
                print(f"Skipped {video_path.name}; source was left unmarked.")
                continue

        try:
            REAL_DIR.mkdir(parents=True, exist_ok=True)
            # Stage all 500 images so a failed extraction leaves old images intact.
            with tempfile.TemporaryDirectory(prefix=f".{usn}_", dir=REAL_DIR) as temp_dir:
                staged_dir = Path(temp_dir)
                count = extract_frames(video_path, staged_dir)
                output_dir.mkdir(parents=True, exist_ok=True)
                for image_path in existing_images:
                    image_path.unlink()
                for staged_image in staged_dir.glob("frame_*.jpg"):
                    shutil.move(str(staged_image), str(output_dir / staged_image.name))

            video_path.rename(marked_path)
            print(f"Saved {count} images to {output_dir}; renamed video to {marked_path.name}")
        except (OSError, RuntimeError) as error:
            print(f"Extraction failed for {video_path.name}: {error}")


if __name__ == "__main__":
    main()
