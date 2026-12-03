# Dataset_collection_using_ai_model

## Vercel deployment

This repository is configured as one Vercel FastAPI project. The root
`vercel_api.py` entry point serves the `frontend/` files on the same origin and exposes registration and
dataset-upload endpoints. Face embeddings are intentionally not generated in
the Vercel function; dataset images are uploaded directly to the private
Supabase Storage bucket using short-lived signed upload tokens.

In Vercel, connect this repository on the `main` branch and use the repository
root as the project root. Select the FastAPI framework preset. Add these server
environment variables in the Vercel project settings:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_KEY` (a server-side secret/service-role key)
- `SUPABASE_ANON_KEY` (the browser-safe publishable/anon key)

Never expose `SUPABASE_SERVICE_KEY` in frontend code. The browser receives only
the publishable key from `/public-config`.

The API and static site share a Vercel origin, so production requests use
relative paths. For local development, run `run_backend.ps1` and open
`http://127.0.0.1:8000/`.

The browser guides six capture stages (front 5, left 8, right 8, up 8, down 8,
closer/back 8). It checks face size, lighting, blur, pose changes, and frame
similarity, then uploads each accepted JPEG directly to private Supabase Storage.
The API validates the stored JPEG and updates the student's `PENDING`,
`IN_PROGRESS`, or `COMPLETED` count from the saved objects, so another visit can
resume from cloud progress. The private storage bucket permits the JPEG, JSON,
ZIP, and binary objects used by registration and the existing embedding pipeline;
each face JPEG is separately validated by the API and limited to 5 MB.

The lightweight Vercel deployment does not generate InsightFace embeddings;
that processing stage must create `embeddings.npy` before a student is available
to the separate recognition backend. The recognition and attendance routes in
the lightweight Vercel API remain disabled.

### Continuous movement video processing

The existing capture page can record one continuous video after participant
identity verification. It timestamps the five instructed pose windows, uploads
the original to `face-datasets/raw_videos/original_recordings/<USN>/` using a
short-lived signed URL, then calls the configured Python processing service.
That service splits the original by manifest timestamps and stores clips under
`processed_clips/<USN>/<session>/<predicted movement>/`, retaining the original.
It also copies categorized clips and prediction JSON into
`MOVEMENT_DATASET_DIR/<predicted movement>/` on the processing host (defaults to
`dataset/`). Set this to persistent storage when deploying the worker.
Additive `video_sessions` and `video_clips` table definitions and allowed video
MIME types are in `backend/schema.sql`; apply the SQL manually before enabling
this feature. No production schema or bucket settings were changed by this code
update.

Configure `VIDEO_PROCESSOR_URL` in Vercel and set the same random
`VIDEO_PROCESSOR_SERVICE_TOKEN` in both Vercel and the processing service. Both
services must be reachable over HTTPS. The processing service runs the existing
`backend/main.py` with dependencies from `backend/requirements-processing.txt`.
The worker also exposes authenticated `POST /classify-movement-clip` for a
standalone uploaded clip. To recover a failed session, resend its original
`/process-video-session` request with the same session ID and manifest; completed
clip records are skipped on retry.

Movement classification currently uses an experimental OpenCV optical-flow
heuristic, not a trained video model. Confidence is a motion-strength score and
is not calibrated; ambiguous/no-motion clips are marked `Unclassified`. Do not
use these predictions as validated identity or attendance decisions.

If this project already has Supabase tables, run `backend/schema.sql` in the
Supabase SQL Editor to add the capture-state columns and private-storage limits.

## Run locally on Windows

From PowerShell in the project directory:

```powershell
.\venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
.\run_backend.ps1
```

Then open `http://127.0.0.1:8000/`. Browser camera access requires localhost or
HTTPS. Configure `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, and `SUPABASE_ANON_KEY`
in the local environment before launching the server.
