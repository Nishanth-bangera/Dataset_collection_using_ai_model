const video = document.getElementById("video");
const startButton = document.getElementById("startCamera");
const stopButton = document.getElementById("stopCamera");
const submitButton = document.getElementById("submitVideo");
const demoButton = document.getElementById("demoButton");
const demoOverlay = document.getElementById("demoOverlay");
const exitDemoButton = document.getElementById("exitDemo");
const startDemoButton = document.getElementById("startDemo");
const submitDemoButton = document.getElementById("submitDemo");
const demoDoll = document.getElementById("demoDoll");
const demoInstruction = document.getElementById("demoInstruction");
const demoCountdown = document.getElementById("demoCountdown");
const demoPoseLabel = document.getElementById("demoPoseLabel");
const demoMessage = document.getElementById("demoMessage");
const demoProgressFill = document.getElementById("demoProgressFill");
const demoProgressText = document.getElementById("demoProgressText");
const instruction = document.getElementById("instruction");
const faceStatus = document.getElementById("faceStatus");
const lightStatus = document.getElementById("lightStatus");
const blurStatus = document.getElementById("blurStatus");
const cameraMessage = document.getElementById("cameraMessage");
const progressFill = document.getElementById("progressFill");
const progressText = document.getElementById("progressText");
const progressTrack = document.querySelector('[role="progressbar"]');
const voiceGuidance = document.getElementById("voiceGuidance");
const cameraFacing = document.getElementById("cameraFacing");
const studentSession = document.getElementById("studentSession");
const videoStatusText = document.getElementById("videoStatus");
const registeredUSN = (localStorage.getItem("registeredUSN") || "").trim().toUpperCase();
const API_BASE_URL = window.location.port === "5500" ? "http://127.0.0.1:8000" : "";
const IMAGE_LIMIT = 45; // legacy registration status display only
const MOVEMENT_SEQUENCE = [
    {name:"Left", stage:"LEFT", instruction:"Please Look Left"},
    {name:"Front", stage:"FRONT", instruction:"Please Look Front"},
    {name:"Right", stage:"RIGHT", instruction:"Please Look Right"},
    {name:"Up", stage:"UP", instruction:"Please Look Up"},
    {name:"Down", stage:"DOWN", instruction:"Lower your chin and look down"}
];
const MULTIPLE_PERSON_WARNING = "Multiple persons detected. Please keep only one person in front of the camera.";
const fingerprintCanvas = document.createElement("canvas");
fingerprintCanvas.width = 8;
fingerprintCanvas.height = 8;
const fingerprintContext = fingerprintCanvas.getContext("2d", {willReadFrequently:true});
const qualityCanvas = document.createElement("canvas");
qualityCanvas.width = 80;
qualityCanvas.height = 60;
const qualityContext = qualityCanvas.getContext("2d", {willReadFrequently:true});

let stream = null;
let faceLandmarker = null;
let faceModelPromise = null;
let running = false;
let processingFrame = false;
let capturePreparing = false;
let count = 0;
let savedNames = new Set();
let browserSupabasePromise = null;
let browserSupabaseConfigPromise = null;
let tusClientPromise = null;
let lastSpokenText = "";
let lastSpokenAt = 0;
let voiceQueue = [];
let voiceActive = false;
let lastAcceptedMetrics = null;
let lastAcceptedFingerprint = null;
let lastCaptureAt = 0;
let retryAfter = 0;
let lastQualityCheckAt = 0;
let lastDetectionAt = 0;
let latestQualityGood = false;
let identityVerifiedAt = 0;
let identityVerificationRunning = false;
let identityRetryAfter = 0;
let latestPoseMetrics = null;
let videoWorkflowStarted = false;
let videoWorkflowRunning = false;
let videoAlreadySubmitted = false;
let registrationStatusVerified = false;
let mediaRecorder = null;
let recordedChunks = [];
let stopWorkflow = false;
const completedMovementStages = new Set();
let pendingVideoBlob = null;
let pendingManifest = null;
let pendingVideoUpload = null;
let frontPitchBaseline = null;
let activeMovementInstruction = null;
let multipleFacesPresent = false;
let countdownActive = false;
let demoRunToken = 0;
const DEMO_MOVEMENTS = [
    {name:"Left", stage:"LEFT", pose:"pose-left"},
    {name:"Front", stage:"FRONT", pose:""},
    {name:"Right", stage:"RIGHT", pose:"pose-right"},
    {name:"Up", stage:"UP", pose:"pose-up"},
    {name:"Down", stage:"DOWN", pose:"pose-down"}
];

let captureOwner = null;
try {
    captureOwner = JSON.parse(sessionStorage.getItem("faceCaptureOwner") || "null");
} catch {
    captureOwner = null;
}

function setProgress() {
    const safeCount = count;
    const percent = Math.round(completedMovementStages.size / MOVEMENT_SEQUENCE.length * 100);
    progressFill.style.width = percent + "%";
    progressText.textContent = completedMovementStages.size + "/" + MOVEMENT_SEQUENCE.length + " movements verified (" + percent + "%)";
    progressTrack.setAttribute("aria-valuenow", String(percent));
    document.querySelectorAll(".movement-row[data-stage]").forEach(item => {
        const completed = completedMovementStages.has(item.dataset.stage);
        item.classList.toggle("is-complete", completed);
        const status = item.querySelector("span");
        if (status) status.textContent = completed ? "Verified" : (item.classList.contains("is-active") ? "In progress" : "Waiting");
    });
}

function cancelVoice() {
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    voiceQueue = [];
    voiceActive = false;
    lastSpokenText = "";
}

function speak(text, force = false) {
    if (!voiceGuidance.checked || !("speechSynthesis" in window) || !text) return;
    if (!force && text === lastSpokenText && Date.now() - lastSpokenAt < 8000) return;
    if (force) {
        speechSynthesis.cancel();
        voiceQueue = [];
        voiceActive = false;
    }
    if (!force && (voiceQueue.includes(text) || (voiceActive && text === lastSpokenText))) return;
    voiceQueue.push(text);
    playNextVoice();
}

function playNextVoice() {
    if (!voiceGuidance.checked || voiceActive || !voiceQueue.length) return;
    const text = voiceQueue.shift();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = 0.92;
    lastSpokenText = text;
    lastSpokenAt = Date.now();
    voiceActive = true;
    utterance.onend = utterance.onerror = () => {
        voiceActive = false;
        playNextVoice();
    };
    speechSynthesis.speak(utterance);
}

function setInstruction(text, speakText = false, forceVoice = false) {
    instruction.textContent = text;
    if (speakText) speak(text, forceVoice);
}

function showError(error) {
    const message = error && error.message ? error.message : "Something went wrong.";
    cameraMessage.textContent = message;
    setInstruction(message);
}

async function apiJson(path, options = {}) {
    const response = await fetch(API_BASE_URL + path, options);
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.detail || "Request failed (" + response.status + ").");
    return body;
}

async function refreshCaptureStatus() {
    const status = await apiJson("/face-capture/" + encodeURIComponent(registeredUSN) + "/status", {
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({email:captureOwner.email, mobile:captureOwner.mobile})
    });
    savedNames = new Set(status.captured_images || []);
    count = Math.min(savedNames.size, IMAGE_LIMIT);
    lastAcceptedMetrics = null;
    lastAcceptedFingerprint = null;
    setProgress();
    return status;
}

async function getBrowserSupabaseConfig() {
    if (!browserSupabaseConfigPromise) {
        browserSupabaseConfigPromise = apiJson("/public-config").catch(error => {
            browserSupabaseConfigPromise = null;
            throw error;
        });
    }
    return browserSupabaseConfigPromise;
}

async function getBrowserSupabaseClient() {
    if (!browserSupabasePromise) {
        browserSupabasePromise = (async () => {
            const config = await getBrowserSupabaseConfig();
            const {createClient} = await import("https://esm.sh/@supabase/supabase-js@2");
            return createClient(config.supabase_url, config.supabase_publishable_key);
        })();
    }
    return browserSupabasePromise;
}

function nextAvailableFilename() {
    for (let number = 1; number <= IMAGE_LIMIT; number++) {
        const filename = "image_" + String(number).padStart(3, "0") + ".jpg";
        if (!savedNames.has(filename) && !reservedNames.has(filename)) return filename;
    }
    return null;
}

async function storeCapturedBlob(blob, filename) {
    const credentials = {email:captureOwner.email, mobile:captureOwner.mobile, filename:filename};
    const signed = await apiJson("/face-capture/" + encodeURIComponent(registeredUSN) + "/upload-url", {
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify(credentials)
    });
    const supabase = await getBrowserSupabaseClient();
    const file = new File([blob], filename, {type:"image/jpeg"});
    const {error} = await supabase.storage.from(signed.bucket).uploadToSignedUrl(
        signed.path, signed.token, file, {contentType:"image/jpeg", upsert:false}
    );
    if (error) throw new Error("Image upload failed: " + error.message);
    await apiJson("/face-capture/" + encodeURIComponent(registeredUSN) + "/confirm", {
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify(credentials)
    });
    savedNames.add(filename);
    count = savedNames.size;
    setProgress();
    cameraMessage.textContent = "Saved image " + count + " of " + IMAGE_LIMIT + " to private storage.";
    if (count === IMAGE_LIMIT) {
        running = false;
        stopCameraTracks();
        setInstruction("Your face registration is complete. All 45 images are saved.");
        cameraMessage.textContent = "All 45 images have been confirmed in private storage.";
        startButton.disabled = true;
        stopButton.disabled = true;
    }
}

async function drainUploadQueue() {
    if (uploadWorkerRunning) return;
    uploadWorkerRunning = true;
    while (uploadQueue.length) {
        const item = uploadQueue.shift();
        try {
            await storeCapturedBlob(item.blob, item.filename);
            reservedNames.delete(item.filename);
        } catch (error) {
            cameraMessage.textContent = error.message || "Image could not be saved. Please keep moving naturally; capture will retry.";
            retryAfter = performance.now() + 1000;
            try {
                const status = await refreshCaptureStatus();
                reservedNames.delete(item.filename);
                if (status.complete) {
                    running = false;
                    stopCameraTracks();
                    setInstruction("Your face registration is complete. All 45 images are saved.");
                }
            } catch {
                // Keep the filename reserved until status can be checked, so a
                // completed upload is never overwritten after a lost response.
            }
            console.error("Face capture upload failed", error);
        }
    }
    uploadWorkerRunning = false;
}

function queueCurrentFrame(metrics, fingerprint) {
    if (capturePreparing || reservedNames.size >= MAX_PENDING_IMAGES) return;
    const filename = nextAvailableFilename();
    if (!filename) return;
    capturePreparing = true;
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(video.videoWidth, 640);
    canvas.height = Math.round(canvas.width * video.videoHeight / video.videoWidth);
    const context = canvas.getContext("2d", {willReadFrequently:false});
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(blob => {
        capturePreparing = false;
        if (!blob) return;
        reservedNames.add(filename);
        lastAcceptedMetrics = metrics;
        lastAcceptedFingerprint = fingerprint;
        lastCaptureAt = performance.now();
        uploadQueue.push({blob, filename});
        void drainUploadQueue();
    }, "image/jpeg", 0.88);
}

async function loadFaceModel() {
    const {FaceLandmarker, FilesetResolver} = await import(
        "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14"
    );
    const vision = await FilesetResolver.forVisionTasks(
        "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
    );
    faceLandmarker = await FaceLandmarker.createFromOptions(vision, {
        baseOptions: {
            modelAssetPath:"https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
            delegate:"CPU"
        },
        runningMode:"VIDEO",
        numFaces:2,
        minFaceDetectionConfidence:0.65,
        minFacePresenceConfidence:0.65,
        minTrackingConfidence:0.65
    });
}

function ensureFaceModel() {
    if (faceLandmarker) return Promise.resolve();
    if (!faceModelPromise) {
        faceModelPromise = loadFaceModel().catch(error => {
            faceModelPromise = null;
            throw error;
        });
    }
    return faceModelPromise;
}

function getPoseMetrics(landmarks) {
    const nose = landmarks[1];
    const leftEye = landmarks[33];
    const rightEye = landmarks[263];
    const forehead = landmarks[10];
    const chin = landmarks[152];
    const eyeCenterX = (leftEye.x + rightEye.x) / 2;
    const eyeDistance = Math.hypot(rightEye.x - leftEye.x, rightEye.y - leftEye.y);
    const eyeCenterY = (leftEye.y + rightEye.y) / 2;
    const faceHeight = Math.abs(chin.y - forehead.y);
    const xs = landmarks.map(point => point.x);
    const ys = landmarks.map(point => point.y);
    return {
        yaw: eyeDistance ? (nose.x - eyeCenterX) / eyeDistance : 0,
        pitch: faceHeight ? (nose.y - eyeCenterY) / faceHeight : 0,
        roll: Math.atan2(rightEye.y - leftEye.y, rightEye.x - leftEye.x),
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys)
    };
}

function poseDiversity(previous, next) {
    if (!previous) return Infinity;
    const yaw = Math.abs(next.yaw - previous.yaw);
    const pitch = Math.abs(next.pitch - previous.pitch);
    const roll = Math.abs(next.roll - previous.roll);
    const size = Math.abs(next.width - previous.width) / Math.max(previous.width, 0.01);
    return Math.max(yaw, pitch, roll, size);
}

function frameFingerprint(source) {
    fingerprintContext.drawImage(source, 0, 0, 8, 8);
    const pixels = fingerprintContext.getImageData(0, 0, 8, 8).data;
    const gray = [];
    for (let i = 0; i < pixels.length; i += 4) gray.push((pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3);
    return gray;
}

function fingerprintDifference(a, b) {
    if (!a || !b) return Infinity;
    let total = 0;
    for (let index = 0; index < a.length; index++) total += Math.abs(a[index] - b[index]);
    return total / a.length / 255;
}

function qualityChecks(metrics, source) {
    if (metrics.width < 0.13 || metrics.height < 0.13) {
        faceStatus.textContent = "Face Detection: Too far away — move closer";
        return false;
    }
    if (metrics.width > 0.82 || metrics.height > 0.9) {
        faceStatus.textContent = "Face Detection: Too close — move back";
        return false;
    }
    if (!checkLighting(source) || !checkBlur(source)) return false;
    return true;
}

function checkLighting(source) {
    qualityContext.drawImage(source, 0, 0, qualityCanvas.width, qualityCanvas.height);
    const data = qualityContext.getImageData(0, 0, qualityCanvas.width, qualityCanvas.height).data;
    let brightness = 0;
    for (let index = 0; index < data.length; index += 4) brightness += (data[index] + data[index + 1] + data[index + 2]) / 3;
    const average = brightness / (data.length / 4);
    const good = average >= 55 && average <= 245;
    lightStatus.textContent = good ? "Lighting: Good" : (average < 55 ? "Lighting: Too dark" : "Lighting: Too bright");
    lightStatus.style.color = good ? "green" : "red";
    return good;
}

function checkBlur(source) {
    qualityContext.drawImage(source, 0, 0, qualityCanvas.width, qualityCanvas.height);
    const pixels = qualityContext.getImageData(0, 0, qualityCanvas.width, qualityCanvas.height).data;
    const gray = new Float32Array(80 * 60);
    for (let i = 0; i < gray.length; i++) {
        const j = i * 4;
        gray[i] = 0.299 * pixels[j] + 0.587 * pixels[j + 1] + 0.114 * pixels[j + 2];
    }
    let sum = 0;
    let squares = 0;
    let samples = 0;
    for (let y = 1; y < qualityCanvas.height - 1; y++) {
        for (let x = 1; x < qualityCanvas.width - 1; x++) {
            const index = y * 80 + x;
            const lap = gray[index - 80] + gray[index + 80] + gray[index - 1] + gray[index + 1] - 4 * gray[index];
            sum += lap;
            squares += lap * lap;
            samples++;
        }
    }
    const mean = sum / samples;
    const variance = squares / samples - mean * mean;
    const good = variance >= 22;
    blurStatus.textContent = good ? "Image clarity: Clear" : "Image clarity: Blurry — hold steady";
    blurStatus.style.color = good ? "green" : "red";
    return good;
}

function shouldCapture(metrics, fingerprint, now) {
    if (now - lastCaptureAt < CAPTURE_INTERVAL_MS) return false;
    if (!lastAcceptedMetrics) return true;
    const poseDelta = poseDiversity(lastAcceptedMetrics, metrics);
    const frameDelta = fingerprintDifference(lastAcceptedFingerprint, fingerprint);
    return poseDelta >= 0.012 && frameDelta >= 0.012;
}

async function processFrame() {
    const now = performance.now();
    if (!running || processingFrame || video.readyState < 2) return;
    if (now - lastDetectionAt < 80) return;
    lastDetectionAt = now;
    processingFrame = true;
    try {
        const result = faceLandmarker.detectForVideo(video, now);
        const faces = result.faceLandmarks || [];
        if (faces.length === 0) {
            faceStatus.textContent = "Face Detection: Not detected";
            latestPoseMetrics = null;
            multipleFacesPresent = false;
            clearMultiplePersonWarning("No face detected. Keep one face in view.");
            return;
        }
        if (faces.length > 1) {
            faceStatus.textContent = "Multiple faces detected";
            multipleFacesPresent = true;
            cameraMessage.textContent = MULTIPLE_PERSON_WARNING;
            setInstruction(MULTIPLE_PERSON_WARNING);
            return;
        }

        multipleFacesPresent = false;
        clearMultiplePersonWarning("Camera active. Keep one face in view and move naturally.");
        faceStatus.textContent = "Face Detection: Detected";
        const metrics = getPoseMetrics(faces[0]);
        latestPoseMetrics = metrics;
        if (now - lastQualityCheckAt > 350) {
            lastQualityCheckAt = now;
            latestQualityGood = qualityChecks(metrics, video);
        }
        // The video is recorded continuously so its timestamps match the movement manifest.
        if (videoWorkflowStarted && !videoWorkflowRunning) void runVideoWorkflow();
    } finally {
        processingFrame = false;
    }
}

function clearMultiplePersonWarning(message) {
    if (cameraMessage.textContent === MULTIPLE_PERSON_WARNING) cameraMessage.textContent = message;
    if (instruction.textContent === MULTIPLE_PERSON_WARNING) {
        setInstruction(activeMovementInstruction || "Keep one face in view and move naturally.");
    }
}

function poseMatches(stage, metrics) {
    if (!metrics || !stage) return false;
    if (stage === "FRONT") return Math.abs(metrics.yaw) < 0.18 && metrics.pitch >= 0.20 && metrics.pitch <= 0.55;
    if (stage === "LEFT") return metrics.yaw > 0.08;
    if (stage === "RIGHT") return metrics.yaw < -0.08;
    const neutralPitch = frontPitchBaseline ?? 0.34;
    if (stage === "DOWN") return Math.abs(metrics.yaw) < 0.28 && metrics.pitch > neutralPitch + 0.025;
    if (stage === "UP") return Math.abs(metrics.yaw) < 0.28 && metrics.pitch < neutralPitch - 0.025;
    return false;
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function countdownFor(movement) {
    countdownActive = false;
    activeMovementInstruction = movement.instruction;
    instruction.textContent = movement.instruction;
    speak(movement.instruction, true);
    for (const tick of [3, 2, 1]) {
        if (stopWorkflow || !running) throw new Error("Recording cancelled");
        instruction.textContent = movement.instruction + " ? " + tick;
        await sleep(700);
    }
    instruction.textContent = movement.instruction;
}

async function waitForVerifiedPose(stage) {
    let stableSince = 0;
    const frontPitchSamples = [];
    while (running && !stopWorkflow) {
        if (!multipleFacesPresent && poseMatches(stage, latestPoseMetrics)) {
            const now = performance.now();
            if (!stableSince) stableSince = now;
            if (stage === "FRONT") frontPitchSamples.push(latestPoseMetrics.pitch);
            if (now - stableSince >= 450) {
                if (stage === "FRONT" && frontPitchSamples.length) {
                    frontPitchSamples.sort((a, b) => a - b);
                    frontPitchBaseline = frontPitchSamples[Math.floor(frontPitchSamples.length / 2)];
                }
                await sleep(700);
                if (running && !stopWorkflow && !multipleFacesPresent && poseMatches(stage, latestPoseMetrics)) return;
                stableSince = 0;
                frontPitchSamples.length = 0;
            }
        } else {
            stableSince = 0;
            frontPitchSamples.length = 0;
        }
        await sleep(100);
    }
    throw new Error("Recording cancelled");
}

async function uploadLargeVideoWithTus(signed, filename, blob, onProgress) {
    const config = await getBrowserSupabaseConfig();
    const supabaseUrl = new URL(config.supabase_url);
    const storageHost = supabaseUrl.hostname.endsWith(".supabase.co")
        ? `https://${supabaseUrl.hostname.split(".")[0]}.storage.supabase.co`
        : supabaseUrl.origin;
    const tus = await loadTusClient();
    const file = new File([blob], filename, {type:blob.type.split(";")[0]});
    await new Promise((resolve, reject) => {
        const upload = new tus.Upload(file, {
            endpoint:storageHost + "/storage/v1/upload/resumable",
            retryDelays:[0, 1000, 3000, 5000, 10000],
            headers:{"x-signature":signed.token, "apikey":config.supabase_publishable_key},
            metadata:{
                bucketName:signed.bucket,
                objectName:signed.path,
                contentType:blob.type.split(";")[0],
                cacheControl:"3600"
            },
            chunkSize:6 * 1024 * 1024,
            uploadDataDuringCreation:true,
            removeFingerprintOnSuccess:true,
            onError:reject,
            onProgress:(uploaded, total) => onProgress(uploaded, total),
            onSuccess:resolve
        });
        upload.findPreviousUploads().then(previous => {
            if (previous.length) upload.resumeFromPreviousUpload(previous[0]);
            upload.start();
        }).catch(reject);
    });
}

function loadTusClient() {
    if (window.tus && typeof window.tus.Upload === "function") return Promise.resolve(window.tus);
    if (!tusClientPromise) {
        tusClientPromise = new Promise((resolve, reject) => {
            const script = document.createElement("script");
            script.src = "https://cdn.jsdelivr.net/npm/tus-js-client@4/dist/tus.min.js";
            script.async = true;
            script.onload = () => {
                if (window.tus && typeof window.tus.Upload === "function") resolve(window.tus);
                else reject(new Error("The browser upload library did not initialize."));
            };
            script.onerror = () => reject(new Error("Could not load the large-video upload library."));
            document.head.appendChild(script);
        }).catch(error => {
            tusClientPromise = null;
            throw error;
        });
    }
    return tusClientPromise;
}

async function uploadSmallVideoWithProgress(signed, filename, blob, onProgress) {
    const config = await getBrowserSupabaseConfig();
    const encodedPath = signed.path.split("/").map(encodeURIComponent).join("/");
    const uploadUrl = new URL(
        `${config.supabase_url}/storage/v1/object/upload/sign/${encodeURIComponent(signed.bucket)}/${encodedPath}`
    );
    uploadUrl.searchParams.set("token", signed.token);
    await new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open("PUT", uploadUrl.toString());
        request.setRequestHeader("apikey", config.supabase_publishable_key);
        request.setRequestHeader("Content-Type", blob.type.split(";")[0]);
        request.upload.onprogress = event => {
            if (event.lengthComputable) onProgress(event.loaded, event.total);
        };
        request.onerror = () => reject(new Error("Network error while uploading the video."));
        request.onabort = () => reject(new Error("Video upload was interrupted."));
        request.onload = () => {
            if (request.status >= 200 && request.status < 300) resolve();
            else {
                let detail = "Storage rejected the video upload (" + request.status + ").";
                try {
                    const body = JSON.parse(request.responseText);
                    detail = body.message || body.error || detail;
                } catch { /* Use the HTTP status when Storage returns plain text. */ }
                reject(new Error(detail));
            }
        };
        request.send(new File([blob], filename, {type:blob.type.split(";")[0]}));
    });
}

async function uploadCompletedVideo(blob, manifest, onProgress, onConfirming) {
    if (!captureOwner) throw new Error("Student registration is missing.");
    const credentials = {email:captureOwner.email, mobile:captureOwner.mobile};
    if (!pendingVideoUpload || pendingVideoUpload.blob !== blob) {
        const sessionId = crypto.randomUUID();
        const extension = blob.type.startsWith("video/mp4") ? ".mp4" : ".webm";
        const filename = sessionId + extension;
        const signed = await apiJson("/face-capture/" + encodeURIComponent(registeredUSN) + "/video-session", {
            method:"POST", headers:{"Content-Type":"application/json"},
            body:JSON.stringify({...credentials, session_id:sessionId, filename})
        });
        pendingVideoUpload = {blob, sessionId, filename, signed, uploaded:false};
    }
    const {sessionId, filename, signed} = pendingVideoUpload;
    if (!pendingVideoUpload.uploaded) {
        if (blob.size > 6 * 1024 * 1024) {
            await uploadLargeVideoWithTus(signed, filename, blob, onProgress);
        } else {
            await uploadSmallVideoWithProgress(signed, filename, blob, onProgress);
        }
        pendingVideoUpload.uploaded = true;
    }
    onConfirming();
    const result = await apiJson("/face-capture/" + encodeURIComponent(registeredUSN) + "/video-session/complete", {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({...credentials, session_id:sessionId, manifest})
    });
    pendingVideoUpload = null;
    return result;
}

async function submitVideo() {
    if (!pendingVideoBlob || !pendingManifest || submitButton.disabled) return;
    submitButton.disabled = true;
    const megabytes = value => (value / (1024 * 1024)).toFixed(1);
    const onProgress = (uploaded, size) => {
        const percent = size ? Math.min(100, Math.round(uploaded / size * 100)) : 0;
        videoStatusText.textContent = `Uploading original video: ${percent}% (${megabytes(uploaded)} / ${megabytes(size)} MB)`;
        cameraMessage.textContent = "Uploading video to private storage...";
    };
    videoStatusText.textContent = `Preparing ${megabytes(pendingVideoBlob.size)} MB video upload...`;
    cameraMessage.textContent = "Preparing secure video upload...";
    try {
        const result = await uploadCompletedVideo(pendingVideoBlob, pendingManifest, onProgress, () => {
            videoStatusText.textContent = "Upload complete. Confirming private storage...";
            cameraMessage.textContent = "Confirming the original video in private storage...";
        });
        videoStatusText.textContent = result.processing_status === "processing"
            ? "Upload succeeded. Movement clips are processing."
            : "Upload succeeded";
        cameraMessage.textContent = "Your video is submitted. The Down pose and other movement clips are being processed.";
        setInstruction("Video submitted. Movement clips are processing.");
        submitButton.hidden = true;
        startButton.disabled = true;
        stopButton.disabled = true;
        setProgress();
    } catch (error) {
        videoStatusText.textContent = "Submission failed: " + (error.message || "Unknown error");
        cameraMessage.textContent = "Your original recording is retained. Click Submit Video to retry submission and processing.";
        submitButton.disabled = false;
        setProgress();
    }
}

function resetDemo() {
    demoDoll.classList.remove("pose-left", "pose-right", "pose-up", "pose-down");
    document.querySelectorAll("[data-demo-stage]").forEach(row => {
        row.classList.remove("is-active", "is-complete");
        row.querySelector("span").textContent = "Waiting";
    });
    demoInstruction.textContent = "Click Start Demo";
    demoCountdown.textContent = "—";
    demoPoseLabel.textContent = "Ready to begin";
    demoMessage.textContent = "Demo only: no camera access and no upload.";
    demoMessage.classList.remove("is-success");
    demoProgressFill.style.width = "0%";
    demoProgressText.textContent = "0 of 5 movements";
    startDemoButton.textContent = "Start Demo";
    startDemoButton.disabled = false;
    submitDemoButton.hidden = true;
    submitDemoButton.disabled = true;
    submitDemoButton.textContent = "Submit Demo";
}

function openDemo() {
    demoRunToken++;
    resetDemo();
    demoOverlay.hidden = false;
    document.body.style.overflow = "hidden";
    startDemoButton.focus();
}

function closeDemo() {
    demoRunToken++;
    demoOverlay.hidden = true;
    document.body.style.overflow = "";
    demoButton.focus();
}

async function playDemo() {
    const runToken = ++demoRunToken;
    resetDemo();
    startDemoButton.disabled = true;
    for (let index = 0; index < DEMO_MOVEMENTS.length; index++) {
        if (runToken !== demoRunToken || demoOverlay.hidden) return;
        const movement = DEMO_MOVEMENTS[index];
        const row = document.querySelector(`[data-demo-stage="${movement.stage}"]`);
        document.querySelectorAll("[data-demo-stage]").forEach(item => item.classList.remove("is-active"));
        row.classList.add("is-active");
        demoInstruction.textContent = "Please Look " + movement.name;
        demoPoseLabel.textContent = "Following: " + movement.name;
        for (const tick of [3, 2, 1]) {
            if (runToken !== demoRunToken || demoOverlay.hidden) return;
            demoCountdown.textContent = String(tick);
            await sleep(500);
        }
        demoDoll.classList.remove("pose-left", "pose-right", "pose-up", "pose-down");
        if (movement.pose) demoDoll.classList.add(movement.pose);
        demoPoseLabel.textContent = "Looking " + movement.name;
        demoCountdown.textContent = "✓";
        await sleep(700);
        if (runToken !== demoRunToken || demoOverlay.hidden) return;
        row.classList.remove("is-active");
        row.classList.add("is-complete");
        row.querySelector("span").textContent = "Done";
        const completed = index + 1;
        demoProgressFill.style.width = Math.round(completed / DEMO_MOVEMENTS.length * 100) + "%";
        demoProgressText.textContent = completed + " of " + DEMO_MOVEMENTS.length + " movements";
        await sleep(180);
    }
    if (runToken !== demoRunToken) return;
    demoInstruction.textContent = "All movements complete";
    demoPoseLabel.textContent = "Ready to submit";
    demoMessage.textContent = "The example has completed all five movements. Click Submit Demo to preview the final step.";
    startDemoButton.textContent = "Replay Demo";
    startDemoButton.disabled = false;
    submitDemoButton.hidden = false;
    submitDemoButton.disabled = false;
}

function submitDemo() {
    submitDemoButton.disabled = true;
    submitDemoButton.textContent = "Demo Submitted";
    demoInstruction.textContent = "Demo submitted successfully";
    demoPoseLabel.textContent = "Complete";
    demoMessage.textContent = "This was a demo only. No video was recorded or uploaded.";
    demoMessage.classList.add("is-success");
}

async function runVideoWorkflow() {
    if (videoWorkflowRunning || !stream || !window.MediaRecorder) return;
    videoWorkflowRunning = true;
    videoWorkflowStarted = false;
    stopWorkflow = false;
    const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp8") ? "video/webm;codecs=vp8"
        : MediaRecorder.isTypeSupported("video/webm") ? "video/webm" : "video/mp4";
    recordedChunks = [];
    const startedAt = performance.now();
    const manifest = [];
    try {
        try {
            // Lower recording bitrate reduces upload time while keeping capture
            // resolution and movement timing unchanged.
            mediaRecorder = new MediaRecorder(stream, {mimeType, videoBitsPerSecond:800000});
        } catch {
            mediaRecorder = new MediaRecorder(stream, {mimeType});
        }
        mediaRecorder.ondataavailable = event => { if (event.data && event.data.size) recordedChunks.push(event.data); };
        mediaRecorder.start(1000);
        videoStatusText.textContent = "Recording: One continuous video";
        frontPitchBaseline = null;
        for (const movement of MOVEMENT_SEQUENCE) {
            if (stopWorkflow) throw new Error("Recording cancelled");
            document.querySelectorAll(".movement-row[data-stage]").forEach(row => row.classList.toggle("is-active", row.dataset.stage === movement.stage));
            await countdownFor(movement);
            const startSeconds = (performance.now() - startedAt) / 1000;
            await waitForVerifiedPose(movement.stage);
            completedMovementStages.add(movement.stage);
            setProgress();
            manifest.push({movement:movement.name, start_seconds:startSeconds,
                end_seconds:(performance.now() - startedAt) / 1000});
        }
        const stopped = new Promise(resolve => mediaRecorder.addEventListener("stop", resolve, {once:true}));
        if (mediaRecorder.state !== "inactive") mediaRecorder.stop();
        await stopped;
        pendingVideoBlob = new Blob(recordedChunks, {type:mimeType.split(";")[0]});
        pendingManifest = manifest;
        running = false;
        stopCameraTracks();
        videoWorkflowRunning = false;
        videoStatusText.textContent = "Recording complete. Ready to submit.";
        cameraMessage.textContent = "All five movements, including looking down, are complete. Submit your original video.";
        setInstruction("Recording complete. Click Submit Video.");
        submitButton.hidden = false;
        submitButton.disabled = false;
        setProgress();
        startButton.disabled = true;
        stopButton.disabled = true;
    } catch (error) {
        if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
        videoStatusText.textContent = "Failed: " + (error.message || "recording error");
        cameraMessage.textContent = error.message || "Recording could not be completed.";
        setInstruction("Recording stopped. Please start again when ready.");
        videoWorkflowRunning = false;
        running = false;
        stopCameraTracks();
    }
}

function detectLoop() {
    if (!running) return;
    void processFrame().finally(() => {
        if (running) requestAnimationFrame(detectLoop);
    });
}

function stopCameraTracks() {
    if (stream) {
        stream.getTracks().forEach(track => track.stop());
        stream = null;
    }
    video.srcObject = null;
    stopButton.disabled = true;
    startButton.disabled = !captureOwner;
    cameraFacing.disabled = false;
}

async function startCamera() {
    if (running || videoWorkflowStarted) return;
    if (!registrationStatusVerified) {
        showError(new Error("Please wait while registration status is checked."));
        return;
    }
    if (videoAlreadySubmitted) {
        showError(new Error("This student has already submitted a video. Camera capture is disabled."));
        startButton.disabled = true;
        return;
    }
    if (!captureOwner || !captureOwner.email || !captureOwner.mobile) {
        showError(new Error("Return to registration and submit the student's details before starting face capture."));
        return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        showError(new Error("This browser does not support camera access. Use a current browser over HTTPS or localhost."));
        return;
    }
    if (!window.MediaRecorder || !(MediaRecorder.isTypeSupported("video/webm") || MediaRecorder.isTypeSupported("video/mp4"))) {
        showError(new Error("This browser cannot record a supported video format."));
        return;
    }
    try {
        startButton.disabled = true;
        cameraMessage.textContent = "Starting camera...";
        const cameraPromise = navigator.mediaDevices.getUserMedia({
            video:{facingMode:{ideal:cameraFacing.value || "user"}, width:{ideal:640}, height:{ideal:480}},
            audio:false
        });
        const cameraResult = await cameraPromise.then(async value => {
            stream = value;
            video.srcObject = value;
            await video.play();
        }).then(() => ({status:"fulfilled"}), reason => ({status:"rejected", reason}));
        if (cameraResult.status === "rejected") throw cameraResult.reason;
        for (const track of stream.getVideoTracks()) {
            track.addEventListener("ended", () => {
                if (running) {
                    running = false;
                    cameraMessage.textContent = "Camera disconnected. Saved images are safe; start the camera to resume.";
                    stopCameraTracks();
                }
            }, {once:true});
        }
        await ensureFaceModel();
        running = true;
        videoWorkflowStarted = true;
        processingFrame = false;
        capturePreparing = false;
        lastAcceptedMetrics = null;
        lastAcceptedFingerprint = null;
        lastCaptureAt = 0;
        latestQualityGood = false;
        startButton.disabled = true;
        stopButton.disabled = false;
        cameraFacing.disabled = true;
        cameraMessage.textContent = "Camera active. Keep one face in view and move naturally.";
        setInstruction("Camera ready. Follow the movement instructions.", true);
        setProgress();
        detectLoop();
        void runVideoWorkflow();
    } catch (error) {
        running = false;
        stopCameraTracks();
        const message = error.name === "NotAllowedError"
            ? "Camera permission was denied. Allow camera access in browser settings."
            : error.name === "NotFoundError"
                ? "No camera was found on this device."
                : error.name === "NotReadableError"
                    ? "The camera is in use by another app or could not be started."
                    : (error.message || "Camera initialization failed.");
        showError(new Error(message));
        startButton.disabled = false;
    }
}

function initialize() {
    if (!registeredUSN || !captureOwner) {
        studentSession.textContent = "Registration details are missing. Return to the registration page first.";
        startButton.disabled = true;
        setInstruction("Register a student before starting face capture.");
        return;
    }
    studentSession.textContent = "Student: " + (captureOwner.name || "Registered student") + " — USN: " + registeredUSN;
    void ensureFaceModel().catch(error => console.warn("Face model preload failed; it will retry when the camera starts.", error));
    setProgress();
    startButton.disabled = true;
    cameraMessage.textContent = "Checking this student's previous video submission...";
    apiJson("/face-capture/" + encodeURIComponent(registeredUSN) + "/registration-status", {
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({email:captureOwner.email, mobile:captureOwner.mobile})
    }).then(status => {
        registrationStatusVerified = true;
        videoAlreadySubmitted = Boolean(status.video_submitted);
        if (videoAlreadySubmitted) {
            cameraMessage.textContent = "A video has already been submitted for this student. Camera capture is disabled.";
            setInstruction("Video submission is already complete.");
            startButton.disabled = true;
        } else {
            cameraMessage.textContent = "Registration verified. Ready to record the guided movement video.";
            setInstruction("Click Start Camera");
            startButton.disabled = false;
        }
    }).catch(error => {
        cameraMessage.textContent = error.message || "Could not verify the student's registration.";
        setInstruction(cameraMessage.textContent);
        startButton.disabled = true;
    });
}

voiceGuidance.addEventListener("change", () => {
    if (!voiceGuidance.checked) cancelVoice();
    else if (running) speak("Follow the movement shown on screen.");
});
startButton.addEventListener("click", startCamera);
submitButton.addEventListener("click", submitVideo);
demoButton.addEventListener("click", openDemo);
exitDemoButton.addEventListener("click", closeDemo);
startDemoButton.addEventListener("click", playDemo);
submitDemoButton.addEventListener("click", submitDemo);
document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !demoOverlay.hidden) closeDemo();
});
stopButton.addEventListener("click", () => {
    stopWorkflow = true;
    running = false;
    cancelVoice();
    stopCameraTracks();
    cameraMessage.textContent = "Camera stopped. Saved images are safe; start again to resume.";
});
cameraFacing.addEventListener("change", async () => {
    if (!running || processingFrame || uploadWorkerRunning) return;
    running = false;
    stopCameraTracks();
    await startCamera();
});
document.addEventListener("visibilitychange", () => {
    if (document.hidden && running) {
        running = false;
        cancelVoice();
        stopCameraTracks();
        cameraMessage.textContent = "Capture paused. Saved images are safe; start the camera to resume.";
    }
});
window.addEventListener("pagehide", () => {
    running = false;
    if (stream) stream.getTracks().forEach(track => track.stop());
    cancelVoice();
});

initialize();
