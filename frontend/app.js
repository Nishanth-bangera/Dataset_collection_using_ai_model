const IMAGE_COUNT = 40;
const CAPTURE_INTERVAL_MS = 360;
const API_BASE_URL = window.location.port === "5500" ? "http://127.0.0.1:8000" : "";

async function apiJson(path, options = {}) {
  const response = await fetch(API_BASE_URL + path, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.detail || `Request failed (${response.status}).`);
  return body;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function renderRegistration() {
  document.getElementById("root").innerHTML = `
    <main class="shell">
      <section class="card" aria-labelledby="page-title">
        <div class="brand-mark" aria-hidden="true">40</div>
        <h1 id="page-title">Register student</h1>
        <p class="subtitle">Enter your details to begin face capture.</p>
        <form id="registrationForm">
          <label for="name">Full name</label>
          <input id="name" name="name" type="text" autocomplete="name" required maxlength="100">

          <label for="usn">USN</label>
          <input id="usn" name="usn" type="text" autocomplete="off" required maxlength="64" placeholder="Example: 4SN23CS001">

          <label for="email">Email address</label>
          <input id="email" name="email" type="email" autocomplete="email" required maxlength="254">

          <label for="contact_number">Contact number</label>
          <input id="contact_number" name="contact_number" type="tel" inputmode="numeric" autocomplete="tel" pattern="[0-9]{10}" maxlength="10" required>

          <p id="registrationMessage" class="message" role="alert" aria-live="polite"></p>
          <button id="submitRegistration" type="submit">Continue to camera</button>
        </form>
      </section>
    </main>`;

  const form = document.getElementById("registrationForm");
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const message = document.getElementById("registrationMessage");
    const submit = document.getElementById("submitRegistration");
    const name = document.getElementById("name").value.trim();
    const usn = document.getElementById("usn").value.trim().toUpperCase();
    const email = document.getElementById("email").value.trim().toLowerCase();
    const contactNumber = document.getElementById("contact_number").value.trim();

    message.textContent = "";
    if (!name || !usn || !email || !contactNumber) {
      message.textContent = "Complete all fields to continue.";
      return;
    }
    if (!/^[A-Z0-9_.-]{1,64}$/.test(usn)) {
      message.textContent = "USN may contain letters, numbers, dots, hyphens, and underscores.";
      return;
    }
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      message.textContent = "Enter a valid email address.";
      return;
    }
    if (!/^\d{10}$/.test(contactNumber)) {
      message.textContent = "Contact number must contain exactly 10 digits.";
      return;
    }

    submit.disabled = true;
    submit.textContent = "Registering…";
    try {
      const student = await apiJson("/register", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({name, usn, email, mobile: contactNumber})
      });
      localStorage.setItem("registeredUSN", student.student || usn);
      sessionStorage.setItem("faceCaptureOwner", JSON.stringify({
        name: student.name || name,
        email: student.email || email,
        mobile: student.mobile || contactNumber,
        contact_number: contactNumber
      }));
      window.location.assign("face_capture.html");
    } catch (error) {
      message.textContent = error.message || "Registration could not be completed.";
      submit.disabled = false;
      submit.textContent = "Continue to camera";
    }
  });
}

function getPrompt(index) {
  if (index < 10) return "Look straight ahead";
  if (index < 20) return "Slowly turn slightly left";
  if (index < 30) return "Slowly turn slightly right";
  if (index < 35) return "Tilt your head slightly up";
  return "Tilt your head slightly down";
}

async function renderCapture() {
  const usn = (localStorage.getItem("registeredUSN") || "").trim().toUpperCase();
  let owner = null;
  try {
    owner = JSON.parse(sessionStorage.getItem("faceCaptureOwner") || "null");
  } catch {
    owner = null;
  }

  document.getElementById("root").innerHTML = `
    <main class="capture-shell">
      <section class="capture-card" aria-labelledby="capture-title">
        <header class="capture-header">
          <div>
            <p class="eyebrow">Automated capture</p>
            <h1 id="capture-title">${owner?.name ? `Hi, ${escapeHtml(owner.name)}` : "Face capture"}</h1>
          </div>
          <button id="cameraSwitch" class="secondary-button" type="button">Use rear camera</button>
        </header>
        <div class="camera-frame">
          <video id="captureVideo" autoplay muted playsinline></video>
          <div id="cameraPrompt" class="camera-prompt">Look straight ahead</div>
        </div>
        <div class="progress-header">
          <strong id="captureCount">Captured: 0 / ${IMAGE_COUNT}</strong>
          <span id="uploadStatus"></span>
        </div>
        <div id="progressTrack" class="progress-track" role="progressbar" aria-label="Capture progress" aria-valuemin="0" aria-valuemax="${IMAGE_COUNT}" aria-valuenow="0">
          <div id="progressFill" class="progress-fill"></div>
        </div>
        <p id="captureMessage" class="capture-message" role="status" aria-live="polite">Requesting camera access…</p>
        <button id="retryUpload" class="retry-button" type="button" hidden>Retry upload</button>
      </section>
    </main>`;

  if (!usn || !owner) {
    document.getElementById("captureMessage").textContent = "Registration details are missing. Please register again.";
    return;
  }

  const video = document.getElementById("captureVideo");
  const switchButton = document.getElementById("cameraSwitch");
  const prompt = document.getElementById("cameraPrompt");
  const message = document.getElementById("captureMessage");
  const countText = document.getElementById("captureCount");
  const uploadStatus = document.getElementById("uploadStatus");
  const progressFill = document.getElementById("progressFill");
  const progressTrack = document.getElementById("progressTrack");
  const retryButton = document.getElementById("retryUpload");

  let facingMode = "user";
  let stream = null;
  let timer = null;
  let captureBusy = false;
  let uploading = false;
  const frames = [];

  function updateCount(count) {
    countText.textContent = `Captured: ${count} / ${IMAGE_COUNT}`;
    progressFill.style.width = `${count / IMAGE_COUNT * 100}%`;
    progressTrack.setAttribute("aria-valuenow", String(count));
  }

  async function openCamera(mode) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Camera access is not available in this browser.");
    }
    if (stream) stream.getTracks().forEach(track => track.stop());
    stream = await navigator.mediaDevices.getUserMedia({
      video: {facingMode: {ideal: mode}, width: {ideal: 1280}, height: {ideal: 720}},
      audio: false
    });
    video.srcObject = stream;
    video.classList.toggle("mirrored", mode === "user");
    await video.play();
  }

  function makeJpeg() {
    if (!video.readyState || video.readyState < 2 || !video.videoWidth) return Promise.resolve(null);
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

  async function finishUploads() {
    if (uploading) return;
    uploading = true;
    retryButton.hidden = true;
    try {
      message.textContent = "Preparing secure uploads…";
      const credentials = {email: owner.email, mobile: owner.mobile || owner.contact_number};
      const signed = await apiJson(`/automated-capture/${encodeURIComponent(usn)}/upload-urls`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(credentials)
      });
      const {createClient} = await import("https://esm.sh/@supabase/supabase-js@2");
      const config = await apiJson("/public-config");
      const supabase = createClient(config.supabase_url, config.supabase_publishable_key);

      let uploaded = 0;
      const workers = Array.from({length: 4}, async (_, workerIndex) => {
        for (let index = workerIndex; index < frames.length; index += 4) {
          const item = signed.uploads[index];
          const {error} = await supabase.storage.from(signed.bucket).uploadToSignedUrl(
            item.path,
            item.token,
            frames[index],
            {contentType: "image/jpeg", upsert: false}
          );
          if (error) throw new Error(`Image ${index + 1} could not be uploaded: ${error.message}`);
          uploaded += 1;
          uploadStatus.textContent = "Uploading";
          message.textContent = `Uploading your images… ${uploaded} / ${IMAGE_COUNT}`;
        }
      });
      await Promise.all(workers);

      await apiJson(`/automated-capture/${encodeURIComponent(usn)}/complete`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(credentials)
      });

      if (stream) stream.getTracks().forEach(track => track.stop());
      document.getElementById("root").innerHTML = `
        <main class="shell">
          <section class="success-card">
            <div class="success-icon" aria-hidden="true">✓</div>
            <p class="eyebrow">Dataset complete</p>
            <h1>Thank you</h1>
            <p>All 40 images for ${escapeHtml(usn)} were uploaded successfully.</p>
            <button id="nextStudent" type="button">Register next student</button>
          </section>
        </main>`;
      document.getElementById("nextStudent").addEventListener("click", () => {
        localStorage.removeItem("registeredUSN");
        sessionStorage.removeItem("faceCaptureOwner");
        window.location.assign("index.html");
      });
    } catch (error) {
      message.textContent = error.message || "Upload did not complete.";
      retryButton.hidden = false;
    } finally {
      uploading = false;
    }
  }

  try {
    await openCamera("user");
    message.textContent = "Hold naturally while the camera captures your images.";
    timer = window.setInterval(async () => {
      if (captureBusy || frames.length >= IMAGE_COUNT) return;
      captureBusy = true;
      try {
        const blob = await makeJpeg();
        if (!blob) return;
        const index = frames.length;
        frames.push(blob);
        updateCount(index + 1);
        prompt.textContent = getPrompt(index);

        if (index + 1 === IMAGE_COUNT) {
          window.clearInterval(timer);
          if (stream) stream.getTracks().forEach(track => track.stop());
          await finishUploads();
        }
      } catch (error) {
        window.clearInterval(timer);
        message.textContent = error.message || "Could not capture a camera frame.";
      } finally {
        captureBusy = false;
      }
    }, CAPTURE_INTERVAL_MS);
  } catch (error) {
    message.textContent = error.name === "NotAllowedError"
      ? "Camera permission was denied. Allow camera access and reload this page."
      : error.message || "Could not start the camera.";
  }

  switchButton.addEventListener("click", async () => {
    const next = facingMode === "user" ? "environment" : "user";
    switchButton.disabled = true;
    try {
      await openCamera(next);
      facingMode = next;
      switchButton.textContent = next === "user" ? "Use rear camera" : "Use front camera";
    } catch (error) {
      message.textContent = error.message || "Could not switch camera.";
    } finally {
      switchButton.disabled = false;
    }
  });

  retryButton.addEventListener("click", finishUploads);

  window.addEventListener("pagehide", () => {
    if (timer) window.clearInterval(timer);
    if (stream) stream.getTracks().forEach(track => track.stop());
  }, {once: true});
}

if (window.location.pathname.endsWith("face_capture.html")) {
  void renderCapture();
} else {
  renderRegistration();
}
