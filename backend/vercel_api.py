"""Lightweight Vercel API for registration and direct-to-Supabase uploads.

Face embeddings and duplicate-face processing stay in the separate processing
module so the Vercel function does not need OpenCV, NumPy, InsightFace, or ONNX.
"""

import json
import io
import base64
import os
import re
import unicodedata
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from urllib.parse import quote

from fastapi import BackgroundTasks, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, EmailStr
from PIL import Image, UnidentifiedImageError
from postgrest.exceptions import APIError
from storage3.types import CreateSignedUploadUrlOptions

from .database import get_supabase

STORAGE_BUCKET = "face-datasets"
IMAGE_COUNT = 45
EXPECTED_FILENAMES = {f"image_{index:03d}.jpg" for index in range(1, IMAGE_COUNT + 1)}
IMAGE_NAME_PATTERN = re.compile(r"^image_(\d{3})\.jpg$")
LEGACY_POSE_FILENAMES = ("front.jpg", "left.jpg", "right.jpg", "up.jpg", "down.jpg")

app = FastAPI(
    title="AI Attendance System",
    description="Student registration and face dataset collection API",
    version="3.0",
)

# Production frontend and API share one Vercel origin. These entries only
# support local Live Server development.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://127.0.0.1:5500", "http://localhost:5500"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization", "apikey", "x-client-info"],
)


class Student(BaseModel):
    name: str
    usn: str
    email: EmailStr
    mobile: str


class DatasetUploadRequest(BaseModel):
    filenames: list[str]


class CaptureImageRequest(BaseModel):
    filename: str
    email: str
    mobile: str


class CaptureOwnerRequest(BaseModel):
    email: str
    mobile: str


class CaptureIdentityRequest(CaptureOwnerRequest):
    image_base64: str


class VideoSessionRequest(CaptureOwnerRequest):
    session_id: str
    filename: str


class VideoCompleteRequest(CaptureOwnerRequest):
    session_id: str
    manifest: list[dict]


class VideoFailureRequest(CaptureOwnerRequest):
    session_id: str
    error_message: str


def _normalized_usn(raw_usn: str) -> str:
    usn = raw_usn.strip().upper()
    if not usn or len(usn) > 64 or "/" in usn or "\\" in usn:
        raise HTTPException(
            status_code=400,
            detail="USN is required and cannot contain path separators",
        )
    return usn


def _normalized_name(value: str | None) -> str:
    normalized = unicodedata.normalize("NFKC", value or "")
    return " ".join(normalized.split()).casefold()


def _same_student(existing: dict, name: str, email: str, mobile: str) -> bool:
    return (
        _normalized_name(existing.get("name")) == _normalized_name(name)
        and str(existing.get("email") or "").strip().casefold() == email.casefold()
        and str(existing.get("mobile") or "").strip() == mobile.strip()
    )


def _storage_folder(usn: str) -> str:
    # Keep ordinary USNs readable while safely encoding punctuation and spaces.
    return quote(usn, safe="-_.~")


def _is_duplicate_error(error: Exception) -> bool:
    return (
        getattr(error, "code", None) == "23505"
        or "duplicate" in str(error).lower()
        or "unique" in str(error).lower()
    )


def _student_exists(usn: str) -> bool:
    result = (
        get_supabase()
        .table("students")
        .select("usn")
        .eq("usn", usn)
        .limit(1)
        .execute()
    )
    return bool(result.data)


def _get_student(usn: str) -> dict | None:
    try:
        result = (
            get_supabase().table("students")
            .select("name,usn,email,mobile,face_capture_count")
            .eq("usn", usn).limit(1).execute()
        )
    except APIError as error:
        message = str(error).casefold()
        capture_columns = (
            "registration_status",
            "face_capture_count",
            "face_registration_completed_at",
            "face_dataset_path",
        )
        if any(column in message for column in capture_columns):
            raise HTTPException(
                status_code=503,
                detail="The Supabase database needs the face-registration upgrade. Run backend/schema.sql in the Supabase SQL Editor, then retry.",
            ) from error
        raise
    return result.data[0] if result.data else None


def _stored_images(usn: str) -> set[str]:
    files = get_supabase().storage.from_(STORAGE_BUCKET).list(
        f"{_storage_folder(usn)}/images"
    ) or []
    return {item.get("name") for item in files if item.get("name")}


def _validate_image_bytes(image_bytes: bytes) -> None:
    if not image_bytes or len(image_bytes) > 5 * 1024 * 1024:
        raise ValueError("Image is empty or exceeds 5 MB")
    with Image.open(io.BytesIO(image_bytes)) as image:
        if image.format != "JPEG" or image.width < 160 or image.height < 160:
            raise ValueError("Face image must be a JPEG at least 160 by 160 pixels")
        image.verify()


def _validate_stored_image(usn: str, filename: str) -> None:
    image_bytes = get_supabase().storage.from_(STORAGE_BUCKET).download(
        f"{_storage_folder(usn)}/images/{filename}"
    )
    _validate_image_bytes(image_bytes)


def _verified_stored_images(usn: str, student: dict) -> set[str]:
    bucket = get_supabase().storage.from_(STORAGE_BUCKET)
    all_stored = _stored_images(usn)
    stored = all_stored & EXPECTED_FILENAMES

    # Migrate the original five named pose files so returning students keep
    # their valid images when they continue registration.
    for index, legacy_name in enumerate(LEGACY_POSE_FILENAMES, start=1):
        if legacy_name not in all_stored:
            continue
        numbered_name = f"image_{index:03d}.jpg"
        legacy_path = f"{_storage_folder(usn)}/images/{legacy_name}"
        if numbered_name not in stored:
            image_bytes = bucket.download(legacy_path)
            try:
                _validate_image_bytes(image_bytes)
            except (UnidentifiedImageError, OSError, ValueError):
                continue
            _storage_upload(
                f"{_storage_folder(usn)}/images/{numbered_name}", image_bytes, "image/jpeg"
            )
            stored.add(numbered_name)
        try:
            bucket.remove([legacy_path])
        except Exception as error:
            raise HTTPException(status_code=503, detail="Legacy face image migration could not be completed") from error

    previously_verified = int(student.get("face_capture_count") or 0)
    new_objects = sorted(
        name for name in stored
        if int(IMAGE_NAME_PATTERN.fullmatch(name).group(1)) > previously_verified
    )
    for filename in new_objects:
        try:
            _validate_stored_image(usn, filename)
        except (UnidentifiedImageError, OSError, ValueError) as error:
            try:
                get_supabase().storage.from_(STORAGE_BUCKET).remove(
                    [f"{_storage_folder(usn)}/images/{filename}"]
                )
            except Exception as cleanup_error:
                raise HTTPException(status_code=503, detail="Invalid image could not be removed from private storage") from cleanup_error
            stored.discard(filename)
    return stored


def _capture_owner(usn: str, email: str, mobile: str) -> dict:
    student = _get_student(usn)
    if not student:
        raise HTTPException(status_code=404, detail="Student is not registered")
    if student["email"].strip().casefold() != email.strip().casefold() or student["mobile"].strip() != mobile.strip():
        raise HTTPException(status_code=403, detail="Registration details do not match this student")
    return student


def _record_capture_progress(usn: str, stored: set[str]) -> int:
    count = len(stored & EXPECTED_FILENAMES)
    status = "COMPLETED" if count == IMAGE_COUNT else ("IN_PROGRESS" if count else "PENDING")
    db = get_supabase()
    completed_at = None
    if status == "COMPLETED":
        current = db.table("students").select("face_registration_completed_at").eq("usn", usn).limit(1).execute()
        completed_at = (
            current.data[0].get("face_registration_completed_at")
            if current.data else None
        ) or datetime.now(timezone.utc).isoformat()
        dataset = db.table("face_datasets").select("usn").eq("usn", usn).limit(1).execute()
        values = {"image_count": count, "processing_status": "pending"}
        if dataset.data:
            db.table("face_datasets").update(values).eq("usn", usn).execute()
        else:
            db.table("face_datasets").insert({"usn": usn, "zip_path": None, **values}).execute()
    else:
        dataset = db.table("face_datasets").select("usn").eq("usn", usn).limit(1).execute()
        if dataset.data:
            db.table("face_datasets").update({
                "image_count": count,
                "processing_status": "in_progress",
            }).eq("usn", usn).execute()
    db.table("students").update({
        "registration_status": status,
        "face_capture_count": count,
        "face_registration_completed_at": completed_at,
        "face_dataset_path": f"{_storage_folder(usn)}/images/" if count else None,
    }).eq("usn", usn).execute()
    return count


def _student_result(student: dict, *, existing: bool) -> dict:
    # Keep registration responsive. The capture page performs the authoritative
    # Storage reconciliation after it opens; registration only needs the
    # already-confirmed database count to decide whether capture is complete.
    count = min(int(student.get("face_capture_count") or 0), IMAGE_COUNT)
    return {
        "student": student["usn"],
        "name": student["name"],
        "email": student["email"],
        "mobile": student.get("mobile"),
        "existing_student": existing,
        "dataset_completed": count == IMAGE_COUNT,
        "image_count": count,
        "registration_status": "COMPLETED" if count == IMAGE_COUNT else ("IN_PROGRESS" if count else "PENDING"),
        "missing_images": sorted(EXPECTED_FILENAMES - {f"image_{index:03d}.jpg" for index in range(1, count + 1)}),
    }


def _ensure_student_details(student: dict) -> None:
    """Create metadata only when absent; never overwrite an existing student file."""
    folder = _storage_folder(student["usn"])
    files = get_supabase().storage.from_(STORAGE_BUCKET).list(folder) or []
    if any(item.get("name") == "student_details.json" for item in files):
        return
    details = {key: student.get(key) for key in ("name", "usn", "email", "mobile")}
    _storage_upload(
        f"{folder}/student_details.json",
        json.dumps(details, indent=2).encode("utf-8"),
        "application/json",
    )


def _dataset_exists(usn: str) -> bool:
    result = (
        get_supabase()
        .table("face_datasets")
        .select("usn")
        .eq("usn", usn)
        .limit(1)
        .execute()
    )
    return bool(result.data)


def _storage_upload(path: str, content: bytes, content_type: str) -> None:
    get_supabase().storage.from_(STORAGE_BUCKET).upload(
        path,
        content,
        {"content-type": content_type, "upsert": "true"},
    )


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/public-config")
def public_config():
    """Return only browser-safe Supabase settings; never return the service key."""
    url = os.getenv("SUPABASE_URL", "").strip()
    publishable_key = (
        os.getenv("SUPABASE_ANON_KEY")
        or os.getenv("SUPABASE_PUBLISHABLE_KEY")
        or ""
    ).strip()
    if not url or not publishable_key:
        raise HTTPException(status_code=503, detail="Supabase public configuration is missing")
    return {"supabase_url": url, "supabase_publishable_key": publishable_key}


@app.post("/register")
def register_student(student: Student):
    name = " ".join(unicodedata.normalize("NFKC", student.name).split())
    usn = _normalized_usn(student.usn)
    email = str(student.email).strip().lower()
    mobile = student.mobile.strip()

    if not re.fullmatch(r"\d{10}", mobile):
        raise HTTPException(status_code=400, detail="Mobile number must contain exactly 10 digits")

    db = get_supabase()
    existing = _get_student(usn)
    if existing:
        if not _same_student(existing, name, email, mobile):
            raise HTTPException(
                status_code=409,
                detail=(
                    "This USN already has a student record with different details. "
                    "Check the USN; if this student is new, ask an administrator to correct the existing record."
                ),
            )
        return _student_result(existing, existing=True)

    try:
        db.table("students").insert(
            {"name": name, "usn": usn, "email": email, "mobile": mobile}
        ).execute()
    except APIError as error:
        if _is_duplicate_error(error):
            # A simultaneous registration may have won the unique constraint.
            existing = _get_student(usn)
            if existing and _same_student(existing, name, email, mobile):
                return _student_result(existing, existing=True)
            raise HTTPException(status_code=409, detail="USN, email or mobile number is already registered") from error
        raise HTTPException(status_code=500, detail="Student registration could not be completed") from error

    # Avoid a Storage round trip here so the browser can move to capture as soon
    # as the student row is saved. Storage metadata is created after dataset
    # upload, when it is actually needed for processing.
    return {
        "student": usn,
        "name": name,
        "email": email,
        "mobile": mobile,
        "existing_student": False,
        "dataset_completed": False,
        "image_count": 0,
        "registration_status": "PENDING",
        "missing_images": sorted(EXPECTED_FILENAMES),
    }


@app.post("/upload-dataset/{usn}")
def create_dataset_upload_urls(usn: str, request: DatasetUploadRequest):
    """Issue one-time upload tokens; image bytes go straight from browser to Storage."""
    usn = _normalized_usn(usn)
    filenames = request.filenames
    if len(filenames) != IMAGE_COUNT or len(set(filenames)) != IMAGE_COUNT or set(filenames) != EXPECTED_FILENAMES:
        raise HTTPException(status_code=400, detail="Exactly 45 numbered face images are required")

    db = get_supabase()
    try:
        student = _get_student(usn)
        if not student:
            raise HTTPException(status_code=404, detail="Student is not registered")
        bucket = db.storage.from_(STORAGE_BUCKET)
        folder = _storage_folder(usn)
        options = CreateSignedUploadUrlOptions(upsert="true")
        missing = EXPECTED_FILENAMES - _stored_images(usn)
        if not missing:
            return {"usn": usn, "bucket": STORAGE_BUCKET, "uploads": [], "already_complete": True}
        def create_upload(filename: str) -> dict:
            path = f"{folder}/images/{filename}"
            signed = bucket.create_signed_upload_url(path, options)
            return {"filename": filename, "path": signed["path"], "token": signed["token"]}

        with ThreadPoolExecutor(max_workers=min(8, len(missing))) as executor:
            uploads = list(executor.map(create_upload, sorted(missing)))
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=503, detail="Could not prepare secure image uploads") from error

    return {
        "usn": usn,
        "bucket": STORAGE_BUCKET,
        "uploads": uploads,
        "existing_images": sorted(EXPECTED_FILENAMES - missing),
    }


@app.post("/face-capture/{usn}/status")
def face_capture_status(usn: str, request: CaptureOwnerRequest):
    usn = _normalized_usn(usn)
    student = _capture_owner(usn, request.email, request.mobile)
    stored = _verified_stored_images(usn, student)
    count = _record_capture_progress(usn, stored)
    return {
        "usn": usn,
        "image_count": count,
        "remaining": IMAGE_COUNT - count,
        "registration_status": "COMPLETED" if count == IMAGE_COUNT else ("IN_PROGRESS" if count else "PENDING"),
        "captured_images": sorted(stored),
        "complete": count == IMAGE_COUNT,
    }


@app.post("/face-capture/{usn}/registration-status")
def face_registration_status(usn: str, request: CaptureOwnerRequest):
    """Check whether this student has a completed video submission."""
    usn = _normalized_usn(usn)
    _capture_owner(usn, request.email, request.mobile)
    folder = f"raw_videos/original_recordings/{_storage_folder(usn)}"
    try:
        db = get_supabase()
        files = db.storage.from_(STORAGE_BUCKET).list(folder) or []
        sessions = db.table("video_sessions").select(
            "raw_video_path,processing_status"
        ).eq("usn", usn).execute().data or []
    except Exception as error:
        raise HTTPException(status_code=503, detail="Could not check this student's video submission") from error
    session_by_name = {
        row.get("raw_video_path", "").rsplit("/", 1)[-1]: row.get("processing_status")
        for row in sessions
    }
    completed_statuses = {"uploaded", "processing", "splitting", "classifying", "completed"}
    video_names = [
        item.get("name", "") for item in files
        if item.get("name", "").lower().endswith((".webm", ".mp4"))
    ]
    submitted = any(
        session_by_name.get(name) in completed_statuses
        # Older submissions predate video_sessions; preserve their lockout.
        or name not in session_by_name
        for name in video_names
    )
    return {
        "usn": usn,
        "video_submitted": submitted,
        "video_count": len(video_names),
        "complete": submitted,
    }


@app.post("/face-capture/{usn}/verify-identity")
def verify_capture_identity(usn: str, request: CaptureIdentityRequest):
    """Proxy a frame to the private recognition service; credentials stay server-side."""
    usn = _normalized_usn(usn)
    _capture_owner(usn, request.email, request.mobile)
    service_url = os.getenv("FACE_RECOGNITION_URL", "").strip().rstrip("/")
    service_token = os.getenv("FACE_RECOGNITION_SERVICE_TOKEN", "").strip()
    if not service_url.startswith("https://") or not service_token:
        raise HTTPException(status_code=503, detail="Identity verification service is not configured")
    try:
        image_bytes = base64.b64decode(request.image_base64, validate=True)
    except (ValueError, TypeError) as error:
        raise HTTPException(status_code=400, detail="Invalid verification image") from error
    if not image_bytes or len(image_bytes) > 2 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Verification image exceeds the size limit")
    payload = json.dumps({"expected_usn": usn, "image_base64": request.image_base64}).encode("utf-8")
    call = urllib.request.Request(
        service_url + "/verify-expected-identity",
        data=payload,
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + service_token},
        method="POST",
    )
    try:
        with urllib.request.urlopen(call, timeout=8) as response:
            result = json.loads(response.read(64 * 1024))
    except urllib.error.HTTPError as error:
        if error.code in (401, 404, 503):
            raise HTTPException(status_code=503, detail="Identity verification is unavailable for this user") from error
        raise HTTPException(status_code=503, detail="Identity verification service rejected the request") from error
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
        raise HTTPException(status_code=503, detail="Identity verification service is unreachable") from error
    return {"verified": bool(result.get("verified")), "reason": result.get("reason", "unverified")}


@app.post("/face-capture/{usn}/video-session")
def create_video_session(usn: str, request: VideoSessionRequest):
    """Create metadata and a one-time private Storage upload URL for one recording."""
    usn = _normalized_usn(usn)
    _capture_owner(usn, request.email, request.mobile)
    folder = f"raw_videos/original_recordings/{_storage_folder(usn)}"
    try:
        db = get_supabase()
        existing_videos = db.storage.from_(STORAGE_BUCKET).list(folder) or []
        sessions = db.table("video_sessions").select(
            "raw_video_path,processing_status"
        ).eq("usn", usn).execute().data or []
    except Exception as error:
        raise HTTPException(status_code=503, detail="Could not check this student's video submission") from error
    session_by_name = {
        row.get("raw_video_path", "").rsplit("/", 1)[-1]: row.get("processing_status")
        for row in sessions
    }
    completed_statuses = {"uploaded", "processing", "splitting", "classifying", "completed"}
    submitted_videos = [
        item.get("name", "") for item in existing_videos
        if item.get("name", "").lower().endswith((".webm", ".mp4"))
        and (
            session_by_name.get(item.get("name", "")) in completed_statuses
            or item.get("name", "") not in session_by_name
        )
    ]
    if submitted_videos:
        raise HTTPException(status_code=409, detail="This student has already submitted a video")
    if not re.fullmatch(r"[a-f0-9-]{32,36}", request.session_id):
        raise HTTPException(status_code=400, detail="Invalid recording session ID")
    if request.filename not in {request.session_id + ".webm", request.session_id + ".mp4"}:
        raise HTTPException(status_code=400, detail="Invalid recording filename")
    path = f"raw_videos/original_recordings/{_storage_folder(usn)}/{request.filename}"
    try:
        signed = get_supabase().storage.from_(STORAGE_BUCKET).create_signed_upload_url(
            path, CreateSignedUploadUrlOptions(upsert="false")
        )
        get_supabase().table("video_sessions").insert({
            "session_id": request.session_id, "usn": usn, "raw_video_path": path,
            "processing_status": "uploading", "movement_manifest": [],
        }).execute()
    except Exception as error:
        raise HTTPException(status_code=503, detail="Could not initialize private video upload") from error
    return {"bucket": STORAGE_BUCKET, "path": signed["path"], "token": signed["token"]}


@app.post("/face-capture/{usn}/video-session/complete")
def complete_video_session(usn: str, request: VideoCompleteRequest, background_tasks: BackgroundTasks):
    usn = _normalized_usn(usn)
    _capture_owner(usn, request.email, request.mobile)
    if [item.get("movement") for item in request.manifest] != ["Left", "Front", "Right", "Up", "Down"]:
        raise HTTPException(status_code=400, detail="The movement manifest must be Left, Front, Right, Up, Down")
    db = get_supabase()
    rows = db.table("video_sessions").select("raw_video_path,processing_status").eq("session_id", request.session_id).eq("usn", usn).limit(1).execute().data or []
    if not rows:
        raise HTTPException(status_code=404, detail="Recording session not found")
    path = rows[0]["raw_video_path"]
    current_status = rows[0]["processing_status"]
    if current_status in {"processing", "splitting", "classifying", "completed"}:
        return {"session_id": request.session_id, "processing_status": current_status, "video_path": path}
    try:
        folder = "/".join(path.split("/")[:-1])
        files = db.storage.from_(STORAGE_BUCKET).list(folder) or []
        if not any(item.get("name") == path.split("/")[-1] for item in files):
            raise HTTPException(status_code=400, detail="Original video is not present in private storage")
        other_video_names = {
            item.get("name", "") for item in files
            if item.get("name", "") != path.split("/")[-1]
            and item.get("name", "").lower().endswith((".webm", ".mp4"))
        }
        other_sessions = db.table("video_sessions").select(
            "raw_video_path,processing_status"
        ).eq("usn", usn).execute().data or []
        other_statuses = {
            row.get("raw_video_path", "").rsplit("/", 1)[-1]: row.get("processing_status")
            for row in other_sessions
        }
        completed_statuses = {"uploaded", "processing", "splitting", "classifying", "completed"}
        if any(
            other_statuses.get(name) in completed_statuses or name not in other_statuses
            for name in other_video_names
        ):
            db.storage.from_(STORAGE_BUCKET).remove([path])
            db.table("video_sessions").update({
                "processing_status": "failed",
                "error_message": "Another original video has already been submitted for this student",
            }).eq("session_id", request.session_id).eq("usn", usn).execute()
            raise HTTPException(status_code=409, detail="This student has already submitted a video")
        db.table("video_sessions").update({
            "processing_status": "processing", "movement_manifest": request.manifest,
        }).eq("session_id", request.session_id).eq("usn", usn).execute()
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=503, detail="Could not confirm private video upload") from error
    background_tasks.add_task(
        _start_video_processing, usn, request.session_id, path, request.manifest
    )
    return {"session_id": request.session_id, "processing_status": "processing", "video_path": path}


def _start_video_processing(usn: str, session_id: str, path: str, manifest: list[dict]):
    """Start clip processing after the upload confirmation response has returned."""
    db = get_supabase()
    service_url = os.getenv("VIDEO_PROCESSOR_URL", "").strip().rstrip("/")
    service_token = os.getenv("VIDEO_PROCESSOR_SERVICE_TOKEN", "").strip()
    if not service_url.startswith("https://") or not service_token:
        detail = "Video processing service is not configured"
    else:
        payload = json.dumps({
            "usn": usn,
            "session_id": session_id,
            "video_path": path,
            "movement_manifest": manifest,
        }).encode("utf-8")
        processing_request = urllib.request.Request(
            service_url + "/process-video-session",
            data=payload,
            headers={"Content-Type": "application/json", "Authorization": "Bearer " + service_token},
            method="POST",
        )
        try:
            with urllib.request.urlopen(processing_request, timeout=10) as response:
                result = json.loads(response.read(64 * 1024))
            if (isinstance(result, dict) and result.get("session_id") == session_id
                    and result.get("processing_status") == "processing"):
                return
            detail = "Processing service returned an invalid response"
        except urllib.error.HTTPError as error:
            detail = f"Video processing service rejected the recording ({error.code})"
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, ValueError):
            detail = "Video processing service could not start the recording"
    db.table("video_sessions").update({
        "processing_status": "failed", "error_message": detail,
    }).eq("session_id", session_id).eq("usn", usn).execute()


@app.post("/face-capture/{usn}/video-session/status")
def video_session_status(usn: str, request: VideoSessionRequest):
    usn = _normalized_usn(usn)
    _capture_owner(usn, request.email, request.mobile)
    rows = get_supabase().table("video_sessions").select(
        "processing_status,error_message,created_at"
    ).eq("session_id", request.session_id).eq("usn", usn).limit(1).execute().data or []
    if not rows:
        raise HTTPException(status_code=404, detail="Recording session not found")
    return rows[0]


@app.post("/face-capture/{usn}/video-session/fail")
def fail_video_session(usn: str, request: VideoFailureRequest):
    usn = _normalized_usn(usn)
    _capture_owner(usn, request.email, request.mobile)
    get_supabase().table("video_sessions").update({
        "processing_status": "failed",
        "error_message": request.error_message[:500] or "Recording or upload failed",
    }).eq("session_id", request.session_id).eq("usn", usn).execute()
    return {"session_id": request.session_id, "processing_status": "failed"}


@app.post("/face-capture/{usn}/upload-url")
def create_capture_image_upload_url(usn: str, request: CaptureImageRequest):
    usn = _normalized_usn(usn)
    student = _capture_owner(usn, request.email, request.mobile)
    match = IMAGE_NAME_PATTERN.fullmatch(request.filename)
    if not match or request.filename not in EXPECTED_FILENAMES:
        raise HTTPException(status_code=400, detail="Invalid face image filename")

    stored = _verified_stored_images(usn, student)
    expected_name = next((name for name in sorted(EXPECTED_FILENAMES) if name not in stored), None)
    if expected_name is None:
        raise HTTPException(status_code=409, detail="Face registration is already complete")
    if request.filename in stored:
        raise HTTPException(status_code=409, detail="This face image is already saved")
    if request.filename != expected_name:
        raise HTTPException(status_code=409, detail=f"Next image must be {expected_name}")
    folder = _storage_folder(usn)
    path = f"{folder}/images/{request.filename}"
    try:
        signed = get_supabase().storage.from_(STORAGE_BUCKET).create_signed_upload_url(
            path, CreateSignedUploadUrlOptions(upsert="false")
        )
    except Exception as error:
        raise HTTPException(status_code=503, detail="Could not prepare a secure image upload") from error
    return {"bucket": STORAGE_BUCKET, "filename": request.filename, "path": signed["path"], "token": signed["token"]}


@app.post("/face-capture/{usn}/confirm")
def confirm_capture_image(usn: str, request: CaptureImageRequest):
    usn = _normalized_usn(usn)
    _capture_owner(usn, request.email, request.mobile)
    if request.filename not in EXPECTED_FILENAMES:
        raise HTTPException(status_code=400, detail="Invalid face image filename")
    stored = _stored_images(usn) & EXPECTED_FILENAMES
    if request.filename not in stored:
        raise HTTPException(status_code=400, detail="Image has not been saved to private storage")
    try:
        _validate_stored_image(usn, request.filename)
    except (UnidentifiedImageError, OSError, ValueError) as error:
        try:
            get_supabase().storage.from_(STORAGE_BUCKET).remove(
                [f"{_storage_folder(usn)}/images/{request.filename}"]
            )
        except Exception as cleanup_error:
            raise HTTPException(status_code=503, detail="Invalid image could not be removed from private storage") from cleanup_error
        raise HTTPException(status_code=400, detail="Saved file is not a valid JPEG image") from error
    except Exception as error:
        raise HTTPException(status_code=503, detail="Could not validate the saved face image") from error
    count = _record_capture_progress(usn, stored)
    return {
        "usn": usn,
        "image_count": count,
        "remaining": IMAGE_COUNT - count,
        "registration_status": "COMPLETED" if count == IMAGE_COUNT else "IN_PROGRESS",
        "complete": count == IMAGE_COUNT,
    }


@app.post("/upload-dataset/{usn}/complete")
def complete_dataset_upload(usn: str):
    """Confirm all expected objects exist and record that face processing is pending."""
    usn = _normalized_usn(usn)
    db = get_supabase()
    try:
        student = _get_student(usn)
        if not student:
            raise HTTPException(status_code=404, detail="Student is not registered")
        stored_names = _stored_images(usn)
        missing_names = EXPECTED_FILENAMES - stored_names
        if missing_names:
            raise HTTPException(
                status_code=400,
                detail=f"Storage is missing required images: {', '.join(sorted(missing_names))}",
            )
        for filename in sorted(EXPECTED_FILENAMES):
            _validate_stored_image(usn, filename)
        _record_capture_progress(usn, stored_names & EXPECTED_FILENAMES)
        _ensure_student_details(student)
    except HTTPException:
        raise
    except APIError as error:
        if _is_duplicate_error(error) and _dataset_exists(usn):
            pass
        else:
            raise HTTPException(status_code=503, detail="Dataset upload could not be recorded") from error
    except Exception as error:
        raise HTTPException(status_code=503, detail="Could not verify uploaded images in Storage") from error

    return {
        "message": "Images uploaded successfully; face processing is pending",
        "usn": usn,
        "image_count": IMAGE_COUNT,
        "processing_status": "pending",
    }


@app.post("/attendance/{usn}")
def attendance_not_available_yet(usn: str):
    raise HTTPException(
        status_code=501,
        detail="Attendance is disabled until live face verification is connected",
    )


@app.post("/recognize-face")
def recognition_not_available_yet():
    raise HTTPException(
        status_code=501,
        detail="Face recognition runs in the separate processing stage, not in the lightweight Vercel API",
    )


# Vercel serves these files on the same origin. Keep a local FastAPI fallback so
# the API can also be imported and exercised outside the Vercel adapter.
if hasattr(app, "frontend"):
    app.frontend("/", directory="frontend")
else:
    from fastapi.staticfiles import StaticFiles
    app.mount("/", StaticFiles(directory="frontend", html=True), name="frontend")
