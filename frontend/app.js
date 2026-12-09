import React, {useEffect, useRef, useState} from "https://esm.sh/react@18.3.1";
import {createRoot} from "https://esm.sh/react-dom@18.3.1/client?external=react";

const h = React.createElement;
const IMAGE_COUNT = 40;
const CAPTURE_INTERVAL_MS = 360;
const API_BASE_URL = window.location.port === "5500" ? "http://127.0.0.1:8000" : "";

async function apiJson(path, options = {}) {
  const response = await fetch(API_BASE_URL + path, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.detail || `Request failed (${response.status}).`);
  return body;
}

function Field({id, label, type = "text", ...props}) {
  return h(React.Fragment, null,
    h("label", {htmlFor: id}, label),
    h("input", {id, name: id, type, required: true, ...props})
  );
}

function Registration() {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setError("");
    const data = new FormData(event.currentTarget);
    const name = String(data.get("name") || "").trim();
    const usn = String(data.get("usn") || "").trim().toUpperCase();
    const email = String(data.get("email") || "").trim().toLowerCase();
    const contactNumber = String(data.get("contact_number") || "").trim();
    if (!name || !usn || !email || !contactNumber) return setError("Complete all fields to continue.");
    if (!/^[A-Z0-9_.-]{1,64}$/.test(usn)) return setError("USN may contain letters, numbers, dots, hyphens, and underscores.");
    if (!/^\S+@\S+\.\S+$/.test(email)) return setError("Enter a valid email address.");
    if (!/^\d{10}$/.test(contactNumber)) return setError("Contact number must contain exactly 10 digits.");

    setBusy(true);
    try {
      const student = await apiJson("/register", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({name, usn, email, contact_number: contactNumber, mobile: contactNumber})
      });
      localStorage.setItem("registeredUSN", student.student || usn);
      sessionStorage.setItem("faceCaptureOwner", JSON.stringify({
        name: student.name || name,
        email: student.email || email,
        mobile: student.mobile || contactNumber,
        contact_number: contactNumber
      }));
      window.location.assign("face_capture.html");
    } catch (reason) {
      setError(reason.message || "Registration could not be completed.");
      setBusy(false);
    }
  }

  return h("main", {className: "shell"},
    h("section", {className: "card", "aria-labelledby": "page-title"},
      h("div", {className: "brand-mark", "aria-hidden": true}, "40"),
      h("h1", {id: "page-title"}, "Register student"),
      h("p", {className: "subtitle"}, "Enter your details to begin face capture."),
      h("form", {onSubmit: submit},
        h(Field, {id: "name", label: "Full name", autoComplete: "name", maxLength: 100}),
        h(Field, {id: "usn", label: "USN", autoComplete: "off", maxLength: 64, placeholder: "Example: 4SN23CS001"}),
        h(Field, {id: "email", label: "Email address", type: "email", autoComplete: "email", maxLength: 254}),
        h(Field, {id: "contact_number", label: "Contact number", type: "tel", inputMode: "numeric", autoComplete: "tel", pattern: "[0-9]{10}", maxLength: 10}),
        h("p", {className: "message", role: "alert", "aria-live": "polite"}, error),
        h("button", {type: "submit", disabled: busy}, busy ? "Registering…" : "Continue to camera")
      )
    )
  );
}

function getPrompt(index) {
  if (index < 10) return "Look straight ahead";
  if (index < 20) return "Slowly turn slightly left";
  if (index < 30) return "Slowly turn slightly right";
  if (index < 35) return "Tilt your head slightly up";
  return "Tilt your head slightly down";
}

function Capture() {
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const framesRef = useRef([]);
  const busyRef = useRef(false);
  const timerRef = useRef(null);
  const [count, setCount] = useState(0);
  const [facingMode, setFacingMode] = useState("user");
  const [prompt, setPrompt] = useState(getPrompt(0));
  const [status, setStatus] = useState("Requesting camera access…");
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [complete, setComplete] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [owner, setOwner] = useState(null);

  const usn = (localStorage.getItem("registeredUSN") || "").trim().toUpperCase();

  useEffect(() => {
    try { setOwner(JSON.parse(sessionStorage.getItem("faceCaptureOwner") || "null")); }
    catch { setOwner(null); }
  }, []);

  async function openCamera(mode) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("Camera access is not available in this browser.");
    if (streamRef.current) streamRef.current.getTracks().forEach(track => track.stop());
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {facingMode: {ideal: mode}, width: {ideal: 1280}, height: {ideal: 720}},
      audio: false
    });
    streamRef.current = stream;
    if (videoRef.current) {
      videoRef.current.srcObject = stream;
      await videoRef.current.play();
    }
  }

  function makeJpeg() {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || !video.videoWidth) return Promise.resolve(null);
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(video.videoWidth, 1280);
    canvas.height = Math.round(canvas.width * video.videoHeight / video.videoWidth);
    const context = canvas.getContext("2d");
    if (facingMode === "user") {
      context.translate(canvas.width, 0);
      context.scale(-1, 1);
    }
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    return new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.88));
  }

  async function finishUploads(frames, currentOwner, studentUSN) {
    setUploading(true);
    setStatus("Preparing secure uploads…");
    setUploadError("");
    try {
      const credentials = {email: currentOwner.email, mobile: currentOwner.mobile || currentOwner.contact_number};
      const signed = await apiJson(`/automated-capture/${encodeURIComponent(studentUSN)}/upload-urls`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(credentials)
      });
      const {createClient} = await import("https://esm.sh/@supabase/supabase-js@2");
      const config = await apiJson("/public-config");
      const supabase = createClient(config.supabase_url, config.supabase_publishable_key);
      setStatus("Uploading your images securely…");
      let uploaded = 0;
      const workers = Array.from({length: 4}, async (_, workerIndex) => {
        for (let index = workerIndex; index < frames.length; index += 4) {
          const item = signed.uploads[index];
          const {error} = await supabase.storage.from(signed.bucket).uploadToSignedUrl(
            item.path, item.token, frames[index], {contentType: "image/jpeg", upsert: false}
          );
          if (error) throw new Error(`Image ${index + 1} could not be uploaded: ${error.message}`);
          uploaded += 1;
          setStatus(`Uploading your images… ${uploaded} / ${IMAGE_COUNT}`);
        }
      });
      await Promise.all(workers);
      await apiJson(`/automated-capture/${encodeURIComponent(studentUSN)}/complete`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(credentials)
      });
      setComplete(true);
      setStatus("All images uploaded successfully.");
    } catch (reason) {
      setUploadError(reason.message || "Upload did not complete.");
      setStatus("Upload needs attention. Your captured frames are still available to retry.");
    } finally {
      setUploading(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    async function begin() {
      if (!usn || !owner) {
        setStatus("Registration details are missing. Please register again.");
        return;
      }
      try {
        await openCamera("user");
        if (cancelled) return;
        setStatus("Hold naturally while the camera captures your images.");
        timerRef.current = window.setInterval(async () => {
          if (busyRef.current || framesRef.current.length >= IMAGE_COUNT) return;
          busyRef.current = true;
          try {
            const blob = await makeJpeg();
            if (!blob) return;
            const next = framesRef.current.length;
            framesRef.current.push(blob);
            setCount(next + 1);
            setPrompt(getPrompt(next));
            if (next + 1 === IMAGE_COUNT) {
              window.clearInterval(timerRef.current);
              if (streamRef.current) streamRef.current.getTracks().forEach(track => track.stop());
              await finishUploads(framesRef.current, owner, usn);
            }
          } catch (reason) {
            window.clearInterval(timerRef.current);
            setStatus(reason.message || "Could not capture a camera frame.");
          } finally {
            busyRef.current = false;
          }
        }, CAPTURE_INTERVAL_MS);
      } catch (reason) {
        setStatus(reason.name === "NotAllowedError"
          ? "Camera permission was denied. Allow camera access and reload this page."
          : reason.message || "Could not start the camera.");
      }
    }
    if (owner !== null) void begin();
    return () => {
      cancelled = true;
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (streamRef.current) streamRef.current.getTracks().forEach(track => track.stop());
    };
  }, [owner]);

  async function switchCamera() {
    const next = facingMode === "user" ? "environment" : "user";
    setSwitching(true);
    try {
      await openCamera(next);
      setFacingMode(next);
    } catch (reason) {
      setStatus(reason.message || "Could not switch camera.");
    } finally {
      setSwitching(false);
    }
  }

  function retryUpload() {
    if (owner && framesRef.current.length === IMAGE_COUNT && !uploading) {
      void finishUploads(framesRef.current, owner, usn);
    }
  }

  function nextStudent() {
    localStorage.removeItem("registeredUSN");
    sessionStorage.removeItem("faceCaptureOwner");
    window.location.assign("index.html");
  }

  if (complete) return h("main", {className: "shell"},
    h("section", {className: "success-card"},
      h("div", {className: "success-icon", "aria-hidden": true}, "✓"),
      h("p", {className: "eyebrow"}, "Dataset complete"),
      h("h1", null, "Thank you"),
      h("p", null, `All 40 images for ${usn} were uploaded successfully.`),
      h("button", {type: "button", onClick: nextStudent}, "Register next student")
    )
  );

  return h("main", {className: "capture-shell"},
    h("section", {className: "capture-card", "aria-labelledby": "capture-title"},
      h("header", {className: "capture-header"},
        h("div", null,
          h("p", {className: "eyebrow"}, "Automated capture"),
          h("h1", {id: "capture-title"}, owner?.name ? `Hi, ${owner.name}` : "Face capture")
        ),
        h("button", {className: "secondary-button", type: "button", onClick: switchCamera, disabled: switching || uploading}, switching ? "Switching…" : facingMode === "user" ? "Use rear camera" : "Use front camera")
      ),
      h("div", {className: "camera-frame"},
        h("video", {ref: videoRef, autoPlay: true, muted: true, playsInline: true, className: facingMode === "user" ? "mirrored" : ""}),
        h("div", {className: "camera-prompt"}, prompt)
      ),
      h("div", {className: "progress-header"},
        h("strong", null, `Captured: ${count} / ${IMAGE_COUNT}`),
        h("span", null, uploading ? "Uploading" : "")
      ),
      h("div", {className: "progress-track", role: "progressbar", "aria-label": "Capture progress", "aria-valuemin": 0, "aria-valuemax": IMAGE_COUNT, "aria-valuenow": count},
        h("div", {className: "progress-fill", style: {width: `${count / IMAGE_COUNT * 100}%`}})
      ),
      h("p", {className: "capture-message", role: "status", "aria-live": "polite"}, status),
      uploadError ? h("button", {type: "button", className: "retry-button", onClick: retryUpload, disabled: uploading}, uploading ? "Retrying…" : "Retry upload") : null
    )
  );
}

function App() {
  return window.location.pathname.endsWith("face_capture.html") ? h(Capture) : h(Registration);
}

createRoot(document.getElementById("root")).render(h(App));
