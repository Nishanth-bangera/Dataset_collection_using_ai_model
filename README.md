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
