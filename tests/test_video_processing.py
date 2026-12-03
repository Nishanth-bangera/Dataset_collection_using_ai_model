import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from backend.video_processing import split_and_classify


class VideoProcessingTests(unittest.TestCase):
    def test_splits_timestamped_intervals_and_preserves_original(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            source = root / "recording.mp4"
            writer = cv2.VideoWriter(str(source), cv2.VideoWriter_fourcc(*"mp4v"), 10, (160, 120))
            self.assertTrue(writer.isOpened())
            for frame_index in range(40):
                frame = np.full((120, 160, 3), frame_index * 4, dtype=np.uint8)
                writer.write(frame)
            writer.release()
            original_size = source.stat().st_size
            intervals = [
                {"movement": name, "start_seconds": start, "end_seconds": start + 0.8}
                for name, start in (("Front", 0.0), ("Left", 0.8), ("Right", 1.6),
                                    ("Up", 2.4), ("Down", 3.2))
            ]

            results = split_and_classify(source, intervals, root / "clips", "session-123")

            self.assertEqual(len(results), 5)
            self.assertTrue(all(Path(item["clip_path"]).is_file() for item in results))
            self.assertEqual(len({item["filename"] for item in results}), 5)
            self.assertTrue(all(item["predicted_movement"] in {
                "Front", "Left", "Right", "Up", "Down", "Unclassified"
            } for item in results))
            self.assertEqual(source.stat().st_size, original_size)


if __name__ == "__main__":
    unittest.main()
