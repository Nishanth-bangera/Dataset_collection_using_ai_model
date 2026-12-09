"""Root Vercel entry point for the FastAPI application."""

from backend.vercel_api import app
from backend.automated_capture import mount_automated_capture

mount_automated_capture(app)
