import cv2
import numpy as np
from pathlib import Path
from threading import Lock
from insightface.app import FaceAnalysis


# Keep paths independent of the shell's current working directory.
DATASET_DIR = Path(__file__).resolve().parent.parent / "student_datasets"
DUPLICATE_SIMILARITY_THRESHOLD = 0.50

_face_app = None
_face_app_lock = Lock()


def _get_face_app():
    global _face_app
    if _face_app is None:
        with _face_app_lock:
            if _face_app is None:
                app = FaceAnalysis(
                    name="buffalo_l",
                    providers=["CPUExecutionProvider"]
                )
                app.prepare(ctx_id=-1, det_size=(640, 640))
                _face_app = app
    return _face_app


def generate_face_embedding(image_path):
    image = cv2.imread(str(image_path))

    if image is None:
        raise ValueError("Unable to read image")

    faces = _get_face_app().get(image)
    if len(faces) != 1:
        raise ValueError("Exactly one face must be visible in the image")

    return faces[0].normed_embedding


def compare_faces(embedding1, embedding2):
    return float(np.dot(embedding1, embedding2))


def recognize_face_from_image(image):
    if image is None or not isinstance(image, np.ndarray) or image.size == 0:
        return {
            "success": False,
            "message": "Invalid image"
        }

    faces = _get_face_app().get(image)

    if len(faces) == 0:
        return {
            "success": False,
            "message": "No face detected"
        }

    if len(faces) > 1:
        return {
            "success": False,
            "message": "Multiple faces detected"
        }

    return {
        "success": True,
        "embedding": np.asarray(faces[0].normed_embedding, dtype=np.float32)
    }


def verify_expected_student(image, expected_usn, threshold, margin):
    """Match one frame only against the expected student's enrolled embeddings."""
    result = recognize_face_from_image(image)
    if not result["success"]:
        return {"verified": False, "reason": result["message"]}
    if threshold is None or margin is None:
        return {"verified": False, "reason": "Identity matching has not been calibrated"}

    if __package__:
        from .embedding_manager import _download_embedding, load_all_embeddings
    else:
        from embedding_manager import _download_embedding, load_all_embeddings
    enrolled = _download_embedding(expected_usn)
    if (enrolled.ndim != 2 or not enrolled.shape[0] or not enrolled.shape[1]
            or not np.isfinite(enrolled).all()):
        return {"verified": False, "reason": "Expected student's embeddings are invalid"}
    norms = np.linalg.norm(enrolled, axis=1, keepdims=True)
    if np.any(norms == 0):
        return {"verified": False, "reason": "Expected student's embeddings are invalid"}

    query = np.asarray(result["embedding"], dtype=np.float32)
    if enrolled.shape[1] != query.size:
        return {"verified": False, "reason": "Embedding dimensions do not match"}
    enrolled = enrolled / norms
    expected_score = float(np.max(enrolled @ query))

    # The runner-up is calculated from other enrolled students where available.
    # Missing/invalid competing embeddings fail closed at the API boundary.
    others = load_all_embeddings()
    other_scores = []
    for usn, values in others.items():
        if usn.upper() == expected_usn.upper():
            continue
        if values.shape[1] != query.size:
            return {"verified": False, "reason": "An enrolled embedding is incompatible"}
        other_scores.append(float(np.max(values @ query)))
    runner_up = max(other_scores, default=-1.0)
    verified = expected_score >= threshold and expected_score - runner_up >= margin
    return {
        "verified": verified,
        "similarity": expected_score,
        "margin": expected_score - runner_up,
        "reason": "match" if verified else "identity confidence is insufficient",
    }


def check_duplicate_face(new_embeddings, current_usn, dataset_dir=DATASET_DIR):
    """Return a possible match against existing students' saved embeddings."""
    new_embeddings = np.asarray(new_embeddings)
    if new_embeddings.ndim != 2 or new_embeddings.shape[0] == 0:
        raise ValueError("At least one valid face embedding is required")

    if dataset_dir is None:
        if __package__:
            from .embedding_manager import load_all_embeddings
        else:
            from embedding_manager import load_all_embeddings

        for usn, old_embeddings in load_all_embeddings().items():
            if usn.upper() == current_usn.upper():
                continue
            if old_embeddings.shape[1] != new_embeddings.shape[1]:
                raise ValueError(f"Saved embeddings for {usn} have an incompatible shape")
            for new_embedding in new_embeddings:
                similarities = old_embeddings @ new_embedding
                similarity = float(np.max(similarities))
                if similarity >= DUPLICATE_SIMILARITY_THRESHOLD:
                    return {
                        "duplicate": True,
                        "matched_student": usn,
                        "similarity": similarity
                    }
        return {
            "duplicate": False,
            "matched_student": None,
            "similarity": None
        }

    for student_folder in dataset_dir.iterdir():
        if not student_folder.is_dir() or student_folder.name.upper() == current_usn.upper():
            continue

        embedding_file = student_folder / "embeddings.npy"
        if not embedding_file.is_file():
            continue

        try:
            old_embeddings = np.load(embedding_file, allow_pickle=False)
        except (OSError, ValueError) as error:
            raise ValueError(f"Cannot read saved embeddings for {student_folder.name}") from error

        if old_embeddings.ndim != 2 or old_embeddings.shape[1] != new_embeddings.shape[1]:
            raise ValueError(f"Saved embeddings for {student_folder.name} have an incompatible shape")

        for new_embedding in new_embeddings:
            for old_embedding in old_embeddings:
                similarity = compare_faces(new_embedding, old_embedding)
                if similarity >= DUPLICATE_SIMILARITY_THRESHOLD:
                    return {
                        "duplicate": True,
                        "matched_student": student_folder.name,
                        "similarity": similarity
                    }

    return {
        "duplicate": False,
        "matched_student": None,
        "similarity": None
    }
