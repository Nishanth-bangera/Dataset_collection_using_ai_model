"""
AI Attendance System – FastAPI backend (Supabase edition).

Storage layout in the 'face-datasets' Supabase Storage bucket:
    <USN>/
        student_details.json
        images/
            image_001.jpg through image_045.jpg (45 guided pose images)
        embeddings.npy
        <USN>.zip
"""

import io
import base64
import hmac
import json
import os
import re
import shutil
import urllib.request
import zipfile
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parent.parent / ".env")
from urllib.parse import quote

import cv2
import numpy as np
from fastapi import FastAPI, HTTPException, UploadFile, File, Header, BackgroundTasks
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, EmailStr
from postgrest.exceptions import APIError

if __package__:
    from .database import get_supabase
    from .face_processing import (
        check_duplicate_face,
        generate_face_embedding,
        recognize_face_from_image,
        verify_expected_student,
    )
    from .embedding_manager import load_all_embeddings
    from .attendance import create_attendance_table, mark_attendance
    from .video_processing import classify_clip, split_and_classify
else:
    from database import get_supabase
    from face_processing import (
        check_duplicate_face,
        generate_face_embedding,
        recognize_face_from_image,
        verify_expected_student,
    )
    from embedding_manager import load_all_embeddings
    from attendance import create_attendance_table, mark_attendance
    from video_processing import classify_clip, split_and_classify

# ── App setup ────────────────────────────────────────────────────────────────

app = FastAPI(
    title="AI Attendance System",
    description="Student Dataset Collection API (Supabase)",
    version="2.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://127.0.0.1:5500",
        "http://localhost:5500",
    ],
    allow_methods=["*"],
    allow_headers=["*"],
)

create_attendance_table()  # no-op with Supabase; kept for compatibility

STORAGE_BUCKET = "face-datasets"

# Local staging directory for temp files during upload (not permanent storage)
_STAGING_DIR = Path(tempfile.gettempdir()) / "ai_attendance_staging"
_STAGING_DIR.mkdir(exist_ok=True)


# ── Pydantic models ───────────────────────────────────────────────────────────

class Student(BaseModel):
    name: str
    usn: str
    email: EmailStr
    mobile: str


class VideoProcessingRequest(BaseModel):
    usn: str
    session_id: str
    video_path: str
    movement_manifest: list[dict]


class ExpectedIdentityRequest(BaseModel):
    expected_usn: str
    image_base64: str


# ── Helpers ───────────────────────────────────────────────────────────────────

def _storage_upload(path: str, data: bytes, content_type: str = "application/octet-stream"):
    """Upload bytes to Supabase Storage, overwriting if the file already exists."""
    db = get_supabase()
    try:
        db.storage.from_(STORAGE_BUCKET).upload(
            path,
            data,
            {"content-type": content_type, "upsert": "true"},
        )
    except Exception as error:
        raise RuntimeError(f"Storage upload failed for {path}: {error}") from error


def _storage_delete(paths: list[str]):
    if not paths:
        return
    get_supabase().storage.from_(STORAGE_BUCKET).remove(paths)


def _student_exists_in_db(usn: str) -> bool:
    db = get_supabase()
    result = db.table("students").select("usn").eq("usn", usn).execute()
    return bool(result.data)


def _dataset_exists_in_storage(usn: str) -> bool:
    """Return True if the student already has an embeddings.npy in Storage."""
    db = get_supabase()
    files = db.storage.from_(STORAGE_BUCKET).list(usn)
    return any(f.get("name") == "embeddings.npy" for f in (files or []))


# ── Routes ────────────────────────────────────────────────────────────────────

@app.get("/")
def home():
    return {"message": "AI Attendance System is running! (Supabase edition)"}


# ── Register student ──────────────────────────────────────────────────────────

@app.post("/register")
def register_student(student: Student):
    name   = student.name.strip()
    usn    = student.usn.strip().upper()
    email  = str(student.email).strip().lower()
    mobile = student.mobile.strip()

    # Keep name and USN format flexible. USN is still required by the request
    # model and database, and database uniqueness prevents duplicate USNs.
    if not re.fullmatch(r"\d{10}", mobile):
        raise HTTPException(status_code=400, detail="Mobile number must contain exactly 10 digits")

    # Check USN early for a clear response; database unique constraints handle races.
    try:
        if _student_exists_in_db(usn):
            raise HTTPException(status_code=409, detail="A student with this USN is already registered")
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=503, detail="Supabase is unavailable") from error

    details = {"name": name, "usn": usn, "email": email, "mobile": mobile}

    db = get_supabase()

    # Insert into Supabase students table
    try:
        db.table("students").insert({
            "name":   name,
            "usn":    usn,
            "email":  email,
            "mobile": mobile,
        }).execute()
    except APIError as error:
        error_msg = str(error)
        if "duplicate" in error_msg.lower() or "unique" in error_msg.lower():
            raise HTTPException(
                status_code=409,
                detail="USN, email or mobile number is already registered",
            ) from error
        raise HTTPException(
            status_code=500,
            detail="Student registration could not be completed",
        ) from error

    # Save student_details.json to Storage
    json_bytes = json.dumps(details, indent=4).encode("utf-8")
    details_path = f"{usn}/student_details.json"
    try:
        _storage_upload(details_path, json_bytes, "application/json")
    except Exception as error:
        try:
            _storage_delete([details_path])
        except Exception:
            pass
        try:
            db.table("students").delete().eq("usn", usn).execute()
        except Exception:
            pass
        raise HTTPException(status_code=503, detail="Student details could not be saved to Storage") from error

    return {
        "message": "Student registered successfully",
        "student": usn,
        "usn":     usn,
    }


# ── Upload face dataset ───────────────────────────────────────────────────────

@app.post("/upload-dataset/{usn}")
async def upload_dataset(usn: str, files: list[UploadFile] = File(...)):
    usn = usn.strip().upper()
    if not re.fullmatch(r"[A-Z0-9]+", usn):
        raise HTTPException(status_code=400, detail="Invalid USN")

    # Student must be registered
    if not _student_exists_in_db(usn):
        raise HTTPException(status_code=404, detail="Student is not registered")

    # No duplicate dataset; fail closed if Storage cannot be checked.
    try:
        if _dataset_exists_in_storage(usn):
            raise HTTPException(status_code=409, detail="A face dataset already exists for this student")
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=503, detail="Supabase Storage is unavailable") from error

    # Require the complete numbered 45-image capture set.
    expected_names = {f"image_{index:03d}.jpg" for index in range(1, 46)}
    received_names = [upload.filename for upload in files]
    if len(files) != 45 or len(set(received_names)) != 45 or set(received_names) != expected_names:
        raise HTTPException(status_code=400, detail="Exactly 45 numbered face images are required")

    # Read + validate every image before doing any permanent work
    validated_files: list[tuple[str, bytes]] = []
    for upload in files:
        content = await upload.read()
        if not content or len(content) > 5 * 1024 * 1024:
            raise HTTPException(status_code=400, detail=f"{upload.filename} is empty or exceeds 5 MB")
        image = cv2.imdecode(np.frombuffer(content, dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise HTTPException(status_code=400, detail=f"{upload.filename} is not a valid image")
        validated_files.append((upload.filename, content))

    # Generate face embeddings in a local temp directory
    try:
        with tempfile.TemporaryDirectory(prefix="dataset-upload-", dir=_STAGING_DIR) as tmp:
            staging = Path(tmp)

            # Write images to temp dir for face_processing helpers
            for filename, content in validated_files:
                (staging / filename).write_bytes(content)

            all_embeddings: list[np.ndarray] = []
            for image_path in sorted(staging.glob("*.jpg")):
                try:
                    all_embeddings.append(generate_face_embedding(image_path))
                except ValueError as error:
                    raise HTTPException(status_code=400, detail=str(error)) from error

            embeddings_array = np.asarray(all_embeddings, dtype=np.float32)
            if embeddings_array.shape[0] != 45:
                raise HTTPException(
                    status_code=400,
                    detail="Could not generate a face embedding for every image",
                )

            # Duplicate-face check against Supabase Storage embeddings
            duplicate_result = check_duplicate_face(
                embeddings_array,
                usn,
                dataset_dir=None,   # signal to use Supabase-backed loader
            )
            if duplicate_result["duplicate"]:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "message": "Possible duplicate face detected. Manual review required.",
                        "matched_student": duplicate_result["matched_student"],
                        "similarity":      duplicate_result["similarity"],
                    },
                )

            # Build the zip in memory
            zip_buffer = io.BytesIO()
            with zipfile.ZipFile(zip_buffer, "w", zipfile.ZIP_DEFLATED) as archive:
                # student details
                db = get_supabase()
                details_bytes = db.storage.from_(STORAGE_BUCKET).download(f"{usn}/student_details.json")
                archive.writestr("student_details.json", details_bytes)
                # images
                for filename, content in validated_files:
                    archive.writestr(f"images/{filename}", content)
                # embeddings
                emb_buffer = io.BytesIO()
                np.save(emb_buffer, embeddings_array)
                archive.writestr("embeddings.npy", emb_buffer.getvalue())

    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(
            status_code=500,
            detail="Face verification or dataset saving failed; no partial dataset was kept",
        ) from error

    # ── All validation passed – upload everything to Supabase Storage ──
    uploaded_paths: list[str] = []
    try:
        # 1. Individual images
        for filename, content in validated_files:
            path = f"{usn}/images/{filename}"
            _storage_upload(path, content, "image/jpeg")
            uploaded_paths.append(path)

        # 2. embeddings.npy
        emb_bytes = io.BytesIO()
        np.save(emb_bytes, embeddings_array)
        embedding_path = f"{usn}/embeddings.npy"
        _storage_upload(embedding_path, emb_bytes.getvalue())
        uploaded_paths.append(embedding_path)

        # 3. Zip archive
        zip_path = f"{usn}/{usn}.zip"
        _storage_upload(zip_path, zip_buffer.getvalue(), "application/zip")
        uploaded_paths.append(zip_path)

        # 4. Log to face_datasets table
        db = get_supabase()
        db.table("face_datasets").insert({
            "usn":         usn,
            "image_count": 45,
            "zip_path":    f"{usn}/{usn}.zip",
        }).execute()
        db.table("students").update({
            "registration_status": "COMPLETED",
            "face_capture_count": 45,
            "face_registration_completed_at": datetime.now(timezone.utc).isoformat(),
            "face_dataset_path": f"{usn}/images/",
        }).eq("usn", usn).execute()

    except Exception as error:
        try:
            _storage_delete(uploaded_paths)
        except Exception:
            pass
        raise HTTPException(
            status_code=500,
            detail="Dataset files could not be saved to cloud storage",
        ) from error

    return {
        "message":     "Dataset uploaded successfully",
        "usn":         usn,
        "image_count": 45,
        "zip_file":    f"{STORAGE_BUCKET}/{usn}/{usn}.zip",
    }


# ── Attendance ────────────────────────────────────────────────────────────────

@app.post("/attendance/{usn}")
def attendance_api(usn: str):
    usn = usn.strip().upper()
    if not re.fullmatch(r"[A-Z0-9]+", usn):
        raise HTTPException(status_code=400, detail="Invalid USN")

    if not _student_exists_in_db(usn):
        raise HTTPException(status_code=404, detail="Student is not registered")

    result = mark_attendance(usn)
    return {"usn": usn, "message": result}


# ── Face recognition ──────────────────────────────────────────────────────────

@app.post("/recognize-face")
async def recognize_face(file: UploadFile = File(...)):
    image_bytes = await file.read(5 * 1024 * 1024 + 1)
    if not image_bytes or len(image_bytes) > 5 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="Image is empty or exceeds 5 MB")

    image_array = np.frombuffer(image_bytes, dtype=np.uint8)
    image = cv2.imdecode(image_array, cv2.IMREAD_COLOR)
    if image is None:
        raise HTTPException(status_code=400, detail="Invalid image")

    try:
        result = recognize_face_from_image(image)
    except Exception as error:
        raise HTTPException(
            status_code=503, detail="Face recognition model is unavailable"
        ) from error

    if not result["success"]:
        return result

    query_embedding = result["embedding"]
    try:
        database = load_all_embeddings()
    except (OSError, ValueError, RuntimeError) as error:
        raise HTTPException(
            status_code=500, detail="Registered face embeddings could not be loaded"
        ) from error

    if not database:
        return {"success": False, "message": "No registered face embeddings found"}

    best_match = None
    best_score = -1.0
    for usn, embeddings in database.items():
        if embeddings.shape[1] != query_embedding.size:
            raise HTTPException(
                status_code=500, detail=f"Stored embeddings for {usn} are incompatible"
            )
        score = float(np.max(embeddings @ query_embedding))
        if score > best_score:
            best_score = score
            best_match = usn

    return {
        "success":              True,
        "recognized_candidate": best_match,
        "similarity":           best_score,
        "message":              "Recognition candidate found. Verify the matching threshold before marking attendance.",
    }


@app.post("/verify-expected-identity")
def verify_expected_identity(request: ExpectedIdentityRequest, authorization: str | None = Header(default=None)):
    """Authenticated service endpoint for Vercel; thresholds stay disabled until calibrated."""
    configured_token = os.getenv("FACE_RECOGNITION_SERVICE_TOKEN", "")
    presented = authorization.removeprefix("Bearer ") if authorization else ""
    if not configured_token or not hmac.compare_digest(presented, configured_token):
        raise HTTPException(status_code=401, detail="Recognition service authentication failed")

    usn = request.expected_usn.strip().upper()
    if not re.fullmatch(r"[A-Z0-9]{1,64}", usn):
        raise HTTPException(status_code=400, detail="Invalid expected student ID")
    if not _student_exists_in_db(usn):
        raise HTTPException(status_code=404, detail="Expected student is not registered")
    threshold_text = os.getenv("FACE_MATCH_THRESHOLD")
    margin_text = os.getenv("FACE_MATCH_MARGIN")
    try:
        threshold = float(threshold_text) if threshold_text is not None else None
        margin = float(margin_text) if margin_text is not None else None
    except ValueError as error:
        raise HTTPException(status_code=503, detail="Identity matching configuration is invalid") from error
    if threshold is None or margin is None or not 0 <= threshold <= 1 or not 0 <= margin <= 1:
        raise HTTPException(status_code=503, detail="Identity matching is disabled pending validation")

    try:
        image_bytes = base64.b64decode(request.image_base64, validate=True)
        if not image_bytes or len(image_bytes) > 2 * 1024 * 1024:
            raise ValueError("invalid image size")
        image = cv2.imdecode(np.frombuffer(image_bytes, dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError("invalid image")
        result = verify_expected_student(image, usn, threshold, margin)
    except (ValueError, TypeError) as error:
        raise HTTPException(status_code=400, detail="Invalid verification image") from error
    except Exception as error:
        raise HTTPException(status_code=503, detail="Identity verification is unavailable") from error
    return result


def _process_video_job(request: VideoProcessingRequest):
    db = get_supabase()
    table = db.table("video_sessions")
    try:
        table.update({"processing_status": "processing", "error_message": None}).eq("session_id", request.session_id).execute()
        storage = db.storage.from_(STORAGE_BUCKET)
        signed = storage.create_signed_url(request.video_path, 3600)
        signed_url = signed.get("signedURL") or signed.get("signedUrl")
        if not signed_url:
            raise ValueError("Could not create a temporary raw-video URL")
        with tempfile.TemporaryDirectory(prefix="movement-video-") as work_dir:
            root = Path(work_dir)
            source = root / "original.webm"
            with urllib.request.urlopen(signed_url, timeout=30) as response, source.open("wb") as output:
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    output.write(chunk)
            table.update({"processing_status": "splitting"}).eq("session_id", request.session_id).execute()
            results = split_and_classify(source, request.movement_manifest, root / "clips", request.session_id)
            table.update({"processing_status": "classifying"}).eq("session_id", request.session_id).execute()
            for result in results:
                predicted = result["predicted_movement"]
                expected = result["expected_movement"]
                dataset_root = Path(os.getenv("MOVEMENT_DATASET_DIR", "dataset")).resolve()
                # The browser's verified pose stage defines the capture label. Keep the
                # classifier prediction as metadata instead of routing a valid Down clip
                # into another student's movement folder on a weak motion score.
                category_dir = dataset_root / expected
                category_dir.mkdir(parents=True, exist_ok=True)
                local_clip = category_dir / result["filename"]
                if not local_clip.exists():
                    shutil.copy2(result["clip_path"], local_clip)
                metadata_path = local_clip.with_suffix(".json")
                if not metadata_path.exists():
                    metadata_path.write_text(json.dumps({
                        key: value for key, value in result.items() if key != "clip_path"
                    }, indent=2), encoding="utf-8")
                destination = f"processed_clips/{request.usn}/{request.session_id}/{expected}/{result['filename']}"
                clip_id = f"{request.session_id}-{result['filename'].rsplit('_', 1)[-1].split('.')[0]}"
                existing = db.table("video_clips").select("clip_id").eq("clip_id", clip_id).limit(1).execute().data or []
                if existing:
                    continue
                folder = "/".join(destination.split("/")[:-1])
                files = storage.list(folder) or []
                if not any(item.get("name") == result["filename"] for item in files):
                    clip_data = Path(result["clip_path"]).read_bytes()
                    storage.upload(destination, clip_data, {"content-type": "video/mp4", "upsert": "false"})
                db.table("video_clips").insert({
                    "clip_id": clip_id, "session_id": request.session_id,
                    "usn": request.usn, "storage_path": destination,
                    "predicted_movement": predicted, "confidence": result["confidence"],
                    "expected_movement": result["expected_movement"],
                    "movement_features": result["features"],
                    "start_seconds": result["start_seconds"], "end_seconds": result["end_seconds"],
                }).execute()
        table.update({"processing_status": "completed"}).eq("session_id", request.session_id).execute()
    except Exception as error:
        table.update({"processing_status": "failed", "error_message": str(error)[:500]}).eq("session_id", request.session_id).execute()


@app.post("/process-video-session", status_code=202)
def process_video_session(request: VideoProcessingRequest, background_tasks: BackgroundTasks,
                          authorization: str | None = Header(default=None)):
    token = os.getenv("VIDEO_PROCESSOR_SERVICE_TOKEN", "")
    supplied = authorization.removeprefix("Bearer ") if authorization else ""
    if not token or not hmac.compare_digest(supplied, token):
        raise HTTPException(status_code=401, detail="Video processor authentication failed")
    if not re.fullmatch(r"[A-Z0-9]{1,64}", request.usn.strip().upper()):
        raise HTTPException(status_code=400, detail="Invalid student ID")
    expected_prefix = f"raw_videos/original_recordings/{quote(request.usn.strip().upper(), safe='-_.~')}/"
    if not request.video_path.startswith(expected_prefix):
        raise HTTPException(status_code=400, detail="Video path is outside the student's raw recording folder")
    labels = [item.get("movement") for item in request.movement_manifest]
    if len(labels) != 5 or set(labels) != {"Front", "Left", "Right", "Up", "Down"}:
        raise HTTPException(status_code=400, detail="A timestamped interval is required for each movement")
    background_tasks.add_task(_process_video_job, request)
    return {"session_id": request.session_id, "processing_status": "processing"}


@app.post("/classify-movement-clip")
async def classify_movement_clip(file: UploadFile = File(...),
                                 authorization: str | None = Header(default=None)):
    """Classify an independently supplied short clip with the experimental visual heuristic."""
    token = os.getenv("VIDEO_PROCESSOR_SERVICE_TOKEN", "")
    supplied = authorization.removeprefix("Bearer ") if authorization else ""
    if not token or not hmac.compare_digest(supplied, token):
        raise HTTPException(status_code=401, detail="Video processor authentication failed")
    suffix = Path(file.filename or "clip.mp4").suffix.lower()
    if suffix not in {".mp4", ".webm", ".mov", ".avi", ".mkv"}:
        suffix = ".mp4"
    try:
        with tempfile.TemporaryDirectory(prefix="movement-classify-") as work_dir:
            source = Path(work_dir) / ("input" + suffix)
            size = 0
            with source.open("wb") as output:
                while chunk := await file.read(1024 * 1024):
                    size += len(chunk)
                    if size > 100 * 1024 * 1024:
                        raise HTTPException(status_code=413, detail="Clip exceeds 100 MB")
                    output.write(chunk)
            if not size:
                raise HTTPException(status_code=400, detail="Clip is empty")
            predicted, confidence, features = classify_clip(source)
            if features.get("error") == "clip could not be decoded":
                raise HTTPException(status_code=400, detail="Clip could not be decoded")
            return {"predicted_movement": predicted, "confidence": confidence,
                    "features": features, "classifier": "experimental_opencv_optical_flow"}
    finally:
        await file.close()
