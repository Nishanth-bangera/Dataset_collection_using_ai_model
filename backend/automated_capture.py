from datetime import datetime, timezone
import io
import re
from urllib.parse import quote

from fastapi import APIRouter, HTTPException
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, EmailStr
from storage3.types import CreateSignedUploadUrlOptions

from .database import get_supabase

router = APIRouter()
BUCKET = "student-datasets"
IMAGE_COUNT = 40
EXPECTED = {f"img_{index:02d}.jpg" for index in range(1, IMAGE_COUNT + 1)}


class CaptureOwner(BaseModel):
    email: EmailStr
    mobile: str


def _usn(raw: str) -> str:
    value = raw.strip().upper()
    if not re.fullmatch(r"[A-Z0-9_.-]{1,64}", value):
        raise HTTPException(status_code=400, detail="Invalid USN")
    return value


def _folder(usn: str) -> str:
    return quote(usn, safe="-_.~")


def _verify_owner(usn: str, owner: CaptureOwner) -> dict:
    result = (get_supabase().table("students").select("usn,name,email,mobile")
              .eq("usn", usn).limit(1).execute())
    if not result.data:
        raise HTTPException(status_code=404, detail="Student is not registered")
    student = result.data[0]
    if (student["email"].strip().casefold() != str(owner.email).strip().casefold()
            or student["mobile"].strip() != owner.mobile.strip()):
        raise HTTPException(status_code=403, detail="Registration details do not match this student")
    return student


def _validate_jpeg(content: bytes) -> None:
    if not content or len(content) > 5 * 1024 * 1024:
        raise ValueError("Image is empty or exceeds 5 MB")
    with Image.open(io.BytesIO(content)) as image:
        if image.format != "JPEG" or image.width < 160 or image.height < 160:
            raise ValueError("Image must be a JPEG at least 160 by 160 pixels")
        image.verify()


@router.post("/{usn}/upload-urls")
def create_upload_urls(usn: str, owner: CaptureOwner):
    usn = _usn(usn)
    _verify_owner(usn, owner)
    storage = get_supabase().storage.from_(BUCKET)
    folder = _folder(usn)
    try:
        existing = storage.list(folder) or []
        existing_names = {item.get("name") for item in existing}
        if EXPECTED & existing_names:
            raise HTTPException(status_code=409, detail="A capture already exists for this student")
        options = CreateSignedUploadUrlOptions(upsert="false")
        uploads = []
        for filename in sorted(EXPECTED):
            signed = storage.create_signed_upload_url(f"{folder}/{filename}", options)
            uploads.append({"filename": filename, "path": signed["path"], "token": signed["token"]})
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=503, detail="Could not prepare secure image uploads") from error
    return {"usn": usn, "bucket": BUCKET, "uploads": uploads}


@router.post("/{usn}/complete")
def complete_capture(usn: str, owner: CaptureOwner):
    usn = _usn(usn)
    student = _verify_owner(usn, owner)
    storage = get_supabase().storage.from_(BUCKET)
    folder = _folder(usn)
    try:
        files = storage.list(folder) or []
        names = {item.get("name") for item in files if item.get("name")}
        missing = EXPECTED - names
        if missing:
            raise HTTPException(status_code=400, detail=f"Storage is missing {len(missing)} expected images")
        for filename in sorted(EXPECTED):
            content = storage.download(f"{folder}/{filename}")
            try:
                _validate_jpeg(content)
            except (UnidentifiedImageError, OSError, ValueError) as error:
                raise HTTPException(status_code=400, detail=f"Invalid image {filename}") from error

        db = get_supabase()
        db.table("students").update({
            "automated_capture_count": IMAGE_COUNT,
            "automated_dataset_path": f"{folder}/",
            "automated_capture_completed_at": datetime.now(timezone.utc).isoformat(),
        }).eq("usn", usn).execute()
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=503, detail="Could not verify or record the uploaded dataset") from error
    return {
        "usn": usn,
        "image_count": IMAGE_COUNT,
        "dataset_path": f"{folder}/",
        "message": "All 40 images were validated and recorded.",
    }


def mount_automated_capture(app):
    app.include_router(router, prefix="/automated-capture", tags=["automated capture"])
