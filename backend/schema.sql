-- ─────────────────────────────────────────────────────────────────────────────
-- AI Attendance System – Supabase Schema  (v2 – run in SQL Editor)
-- ─────────────────────────────────────────────────────────────────────────────

-- 1. Students table
CREATE TABLE IF NOT EXISTS students (
    id         BIGSERIAL PRIMARY KEY,
    usn        TEXT UNIQUE NOT NULL,
    name       TEXT NOT NULL,
    email      TEXT UNIQUE NOT NULL,
    mobile     TEXT UNIQUE NOT NULL,
    registration_status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (registration_status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED')),
    face_capture_count INT NOT NULL DEFAULT 0 CHECK (face_capture_count BETWEEN 0 AND 45),
    face_registration_completed_at TIMESTAMPTZ,
    face_dataset_path TEXT,
    created_at TIMESTAMPTZ DEFAULT now()
);

-- Add capture state to existing student tables.
ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS registration_status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS face_capture_count INT NOT NULL DEFAULT 0;
ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS face_registration_completed_at TIMESTAMPTZ;
ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS face_dataset_path TEXT;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'students_registration_status_check') THEN
        ALTER TABLE public.students
            ADD CONSTRAINT students_registration_status_check
            CHECK (registration_status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'students_face_capture_count_check') THEN
        ALTER TABLE public.students
            ADD CONSTRAINT students_face_capture_count_check
            CHECK (face_capture_count BETWEEN 0 AND 45);
    END IF;
END $$;

-- 2. Face dataset upload log
CREATE TABLE IF NOT EXISTS face_datasets (
    id          BIGSERIAL PRIMARY KEY,
    usn         TEXT REFERENCES students(usn) ON DELETE CASCADE,
    image_count INT DEFAULT 45,
    zip_path    TEXT,
    processing_status TEXT NOT NULL DEFAULT 'pending',
    uploaded_at TIMESTAMPTZ DEFAULT now()
);

-- Raw continuous camera recordings and recoverable processing state.
CREATE TABLE IF NOT EXISTS public.video_sessions (
    session_id TEXT PRIMARY KEY,
    usn TEXT NOT NULL REFERENCES public.students(usn) ON DELETE CASCADE,
    raw_video_path TEXT NOT NULL UNIQUE,
    processing_status TEXT NOT NULL DEFAULT 'recording'
        CHECK (processing_status IN ('recording','uploading','uploaded','processing','splitting','classifying','completed','failed')),
    movement_manifest JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    error_message TEXT
);
CREATE INDEX IF NOT EXISTS video_sessions_usn_created_idx
    ON public.video_sessions (usn, created_at DESC);
CREATE TABLE IF NOT EXISTS public.video_clips (
    clip_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES public.video_sessions(session_id) ON DELETE CASCADE,
    usn TEXT NOT NULL REFERENCES public.students(usn) ON DELETE CASCADE,
    storage_path TEXT NOT NULL UNIQUE,
    predicted_movement TEXT NOT NULL CHECK (predicted_movement IN ('Front','Left','Right','Up','Down','Unclassified')),
    confidence DOUBLE PRECISION NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    expected_movement TEXT,
    movement_features JSONB NOT NULL DEFAULT '{}'::jsonb,
    start_seconds DOUBLE PRECISION NOT NULL,
    end_seconds DOUBLE PRECISION NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Add the processing state when upgrading an existing project.
ALTER TABLE public.face_datasets
ADD COLUMN IF NOT EXISTS processing_status TEXT NOT NULL DEFAULT 'pending';

-- 3. Attendance records
--    usn + date is UNIQUE so a student can only be marked once per day.
CREATE TABLE IF NOT EXISTS attendance (
    id     BIGSERIAL PRIMARY KEY,
    usn    TEXT REFERENCES students(usn) ON DELETE CASCADE,
    date   TEXT NOT NULL,          -- e.g. "2026-11-01"
    time   TEXT NOT NULL,          -- e.g. "09:45:00"
    status TEXT DEFAULT 'Present',
    UNIQUE(usn, date)
);

-- 4. Storage bucket for face images
--    Run this block once; skip if the bucket already exists.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('face-datasets', 'face-datasets', false, 104857600,
        ARRAY['image/jpeg', 'video/webm', 'video/mp4', 'application/json', 'application/zip', 'application/octet-stream'])
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = 104857600,
    allowed_mime_types = ARRAY['image/jpeg', 'video/webm', 'video/mp4', 'application/json', 'application/zip', 'application/octet-stream'];

-- 5. Storage RLS policy – allow the service-role key full access
DROP POLICY IF EXISTS "service role full access" ON storage.objects;
CREATE POLICY "service role full access"
ON storage.objects
FOR ALL
TO service_role
USING (bucket_id = 'face-datasets')
WITH CHECK (bucket_id = 'face-datasets');
