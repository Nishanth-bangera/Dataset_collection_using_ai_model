# Dataset_collection_using_ai_model

This project provides a student registration and facial-dataset capture web app. Its Vercel deployment uses the existing FastAPI entrypoint to serve the frontend and API; Supabase stores student metadata and private media. Existing Supabase environment variable names remain `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, and `SUPABASE_ANON_KEY`.

## Automated capture flow

The React client registers a student, opens the front camera, and captures 40 JPEG frames at roughly 2.8 frames per second. It guides the participant through front, left, right, and up/down angles. After capture, four concurrent workers upload images using short-lived signed URLs to the private `student-datasets` bucket, at `{USN}/img_01.jpg` through `{USN}/img_40.jpg`. The API validates the uploaded JPEGs and records the folder path and completion timestamp on the student row.

The browser still includes the existing guided capture stages and video workflow for face-dataset collection and movement recording. The existing API continues to use the `face-datasets` private bucket and 45 numbered `image_001.jpg` through `image_045.jpg` face images.

## Supabase setup

1. Configure the existing Vercel environment variables (do not rename them):
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_KEY` (server-side secret/service-role key)
   - `SUPABASE_ANON_KEY` (browser-safe key)
2. Run `backend/schema.sql` if the original schema has not been applied.
3. Run `backend/automated_capture_schema.sql` in the Supabase SQL Editor to add automated capture metadata and the private `student-datasets` bucket.
4. Confirm the Vercel project continues to use the repository root and FastAPI framework preset.

The browser receives only the publishable key from `/public-config`; never expose `SUPABASE_SERVICE_KEY` in frontend code. Camera access requires HTTPS in production or localhost for development.

The existing capture workflow checks face size, lighting, blur, pose changes, and frame similarity, then uploads each accepted JPEG directly to private Supabase Storage. The API validates stored JPEGs and tracks the student's `PENDING`, `IN_PROGRESS`, or `COMPLETED` state, allowing a returning student to continue.

The lightweight Vercel deployment does not generate InsightFace embeddings; that processing stage must create `embeddings.npy` before a student is available to the separate recognition backend. Recognition and attendance routes remain disabled until the separate processing stage is connected.

### Continuous movement video processing

The existing capture page can record one continuous video after participant identity verification. It timestamps the five instructed pose windows, uploads the original to `face-datasets/raw_videos/original_recordings/<USN>/` using a short-lived signed URL, then calls the configured Python processing service.

That service splits the original by manifest timestamps and stores clips under `processed_clips/<USN>/<session>/<guided movement>/`, retaining the original. It also copies categorized clips and prediction JSON into `MOVEMENT_DATASET_DIR/<guided movement>/` on the processing host (defaults to `dataset/`). Set this to persistent storage when deploying the worker.

Additive `video_sessions` and `video_clips` table definitions and allowed video MIME types are in `backend/schema.sql`; apply the SQL manually before enabling this feature. No production schema or bucket settings were changed by this code update.

Configure `VIDEO_PROCESSOR_URL` in Vercel and set the same random `VIDEO_PROCESSOR_SERVICE_TOKEN` in both Vercel and the processing service. Both services must be reachable over HTTPS. The processing service runs the existing `backend/main.py` with dependencies from `backend/requirements-processing.txt`.

The worker also exposes authenticated `POST /classify-movement-clip` for a standalone uploaded clip. To recover a failed session, resend its original `/process-video-session` request with the same session ID and manifest; completed clip records are skipped on retry.

Movement classification currently uses an experimental OpenCV optical-flow heuristic, not a trained video model. Confidence is a motion-strength score and is not calibrated; ambiguous/no-motion clips are marked `Unclassified`. Do not use these predictions as validated identity or attendance decisions.

## Local run (Windows)

From PowerShell in the project directory:

```powershell
python -m venv venv
.\venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
.\run_backend.ps1
```

Open `http://127.0.0.1:8000/`. Browser camera access requires localhost or HTTPS. Configure `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, and `SUPABASE_ANON_KEY` in the local environment before launching the server.
