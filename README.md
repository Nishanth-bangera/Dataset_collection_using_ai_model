# Dataset_collection_using_ai_model

This project provides a student registration and facial-dataset capture web app. Its Vercel deployment uses the existing FastAPI entrypoint to serve the frontend and API; Supabase stores student metadata and private media. Existing Supabase environment variable names remain `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, and `SUPABASE_ANON_KEY`.

## Automated capture flow

The React client registers a student, opens the front camera, and captures 40 JPEG frames at roughly 2.8 frames per second. It guides the participant through front, left, right, and up/down angles. After capture, four concurrent workers upload images using short-lived signed URLs to the private `student-datasets` bucket, at `{USN}/img_01.jpg` through `{USN}/img_40.jpg`. The API validates the uploaded JPEGs and records the folder path and completion timestamp on the student row.

## Supabase setup

1. Configure the existing Vercel environment variables (do not rename them):
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_KEY` (server-side secret/service-role key)
   - `SUPABASE_ANON_KEY` (browser-safe key)
2. Run `backend/schema.sql` if the original schema has not been applied.
3. Run `backend/automated_capture_schema.sql` in the Supabase SQL Editor to add automated capture metadata and the private `student-datasets` bucket.
4. Confirm the Vercel project continues to use the repository root and FastAPI framework preset.

The browser receives only the publishable key from `/public-config`; never expose `SUPABASE_SERVICE_KEY` in frontend code. Camera access requires HTTPS in production or localhost for development.

## Local run (Windows)

```powershell
python -m venv venv
.\venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
# Configure the three existing SUPABASE_* variables in the local environment.
.\run_backend.ps1
```

Open `http://127.0.0.1:8000/`. The public hosted app uses the same Vercel FastAPI deployment and does not require a separate Node build step.
