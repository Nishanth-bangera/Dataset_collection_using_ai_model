-- Additive schema for the automated 40-image capture flow.
-- Run in the Supabase SQL Editor. Existing environment variable names and
-- existing face-datasets configuration are unchanged.

ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS automated_capture_count INT NOT NULL DEFAULT 0;
ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS automated_dataset_path TEXT;
ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS automated_capture_completed_at TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'students_automated_capture_count_check'
    ) THEN
        ALTER TABLE public.students
            ADD CONSTRAINT students_automated_capture_count_check
            CHECK (automated_capture_count BETWEEN 0 AND 40);
    END IF;
END $$;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('student-datasets', 'student-datasets', false, 104857600, ARRAY['image/jpeg'])
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = 104857600,
    allowed_mime_types = ARRAY['image/jpeg'];

DROP POLICY IF EXISTS "service role student dataset access" ON storage.objects;
CREATE POLICY "service role student dataset access"
ON storage.objects
FOR ALL
TO service_role
USING (bucket_id = 'student-datasets')
WITH CHECK (bucket_id = 'student-datasets');
