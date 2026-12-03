import { FaceLandmarker, FilesetResolver } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

const video = document.getElementById("video");
const startButton = document.getElementById("startCamera");
const stopButton = document.getElementById("stopCamera");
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
const stageProgress = document.getElementById("stageProgress");
const captureCountText = document.getElementById("captureCount");
const remainingCountText = document.getElementById("remainingCount");
const videoStatusText = document.getElementById("videoStatus");
const registeredUSN = (localStorage.getItem("registeredUSN") || "").trim().toUpperCase();
const API_BASE_URL = window.location.port === "5500" ? "http://127.0.0.1:8000" : "";
const IMAGE_LIMIT = 45; // legacy registration status display only
const MOVEMENT_SEQUENCE = [
    {name:"Front", stage:"FRONT", instruction:"Look directly at the camera."},
    {name:"Left", stage:"LEFT", instruction:"Slowly move your head left."},
    {name:"Right", stage:"RIGHT", instruction:"Slowly move your head right."},
    {name:"Up", stage:"UP", instruction:"Slowly move your head up."},
    {name:"Down", stage:"DOWN", instruction:"Slowly move your head down."}
];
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
let observedPoses = new Set();
let latestQualityGood = false;
let faceWidthBaseline = null;
let identityVerifiedAt = 0;
let identityVerificationRunning = false;
let identityRetryAfter = 0;
let latestPoseMetrics = null;
let videoWorkflowStarted = false;
let videoWorkflowRunning = false;
let mediaRecorder = null;
let recordedChunks = [];
let stopWorkflow = false;
const completedMovementStages = new Set();
const IDENTITY_RECHECK_MS = 2500;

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
    captureCountText.textContent = "Current movement: " + (instruction.textContent || "Ready");
    remainingCountText.textContent = "Video upload: " + (videoWorkflowRunning ? "Recording" : "Not started");
    stageProgress.textContent = "Current Activity: " + (running ? "Guided video recording" : "Ready to record");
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

async function getBrowserSupabaseClient() {
    if (!browserSupabasePromise) {
        browserSupabasePromise = (async () => {
            const config = await apiJson("/public-config");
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

function observePose(metrics) {
    const previousCount = observedPoses.size;
    if (metrics.yaw < -0.10) observedPoses.add("RIGHT");
    else if (metrics.yaw > 0.10) observedPoses.add("LEFT");
    else observedPoses.add("FRONT");
    if (metrics.pitch < 0.32) observedPoses.add("UP");
    if (metrics.pitch > 0.41) observedPoses.add("DOWN");
    if (faceWidthBaseline === null) faceWidthBaseline = metrics.width;
    if (metrics.width > faceWidthBaseline * 1.08 || metrics.width < faceWidthBaseline * 0.92) observedPoses.add("DEPTH");
    if (observedPoses.size !== previousCount) setProgress();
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
            identityVerifiedAt = 0;
            return;
        }
        if (faces.length > 1) {
            faceStatus.textContent = "Multiple faces detected";
            identityVerifiedAt = 0;
            cameraMessage.textContent = "Another person detected. Please keep only one person in front of the camera.";
            speak("Another person detected. Please keep only one person in front of the camera.", true);
            return;
        }

        faceStatus.textContent = "Face Detection: Detected";
        if (identityVerificationRunning || now - identityVerifiedAt > IDENTITY_RECHECK_MS) {
            if (identityVerificationRunning) return;
            if (now < identityRetryAfter) return;
            identityVerificationRunning = true;
            identityVerifiedAt = 0;
            cameraMessage.textContent = "Verifying registered participant… capture paused.";
            setInstruction("Verifying registered participant… capture paused.");
            try {
                const canvas = document.createElement("canvas");
                canvas.width = 320;
                canvas.height = 240;
                canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
                const imageBase64 = await new Promise((resolve, reject) => canvas.toBlob(blob => {
                    if (!blob) return reject(new Error("Could not prepare identity frame"));
                    const reader = new FileReader();
                    reader.onload = () => resolve(String(reader.result).split(",")[1]);
                    reader.onerror = reject;
                    reader.readAsDataURL(blob);
                }, "image/jpeg", 0.78));
                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), 12000);
                let verification;
                try {
                    verification = await apiJson("/face-capture/" + encodeURIComponent(registeredUSN) + "/verify-identity", {
                        method:"POST", headers:{"Content-Type":"application/json"},
                        body:JSON.stringify({email:captureOwner.email, mobile:captureOwner.mobile, image_base64:imageBase64}),
                        signal:controller.signal
                    });
                } catch (error) {
                    if (error.name === "AbortError") {
                        throw new Error("Identity check timed out. The recognition service may be offline or not configured.");
                    }
                    throw error;
                } finally {
                    clearTimeout(timeout);
                }
                if (!verification.verified) throw new Error("Identity could not be confirmed. Please face the camera again.");
                identityVerifiedAt = performance.now();
                identityRetryAfter = 0;
                videoWorkflowStarted = true;
                cameraMessage.textContent = "Registered participant verified.";
                setInstruction("Registered participant verified. Starting movement instructions…");
            } catch (error) {
                identityVerifiedAt = 0;
                identityRetryAfter = performance.now() + 5000;
                cameraMessage.textContent = error.message || "Identity verification unavailable. Capture is paused.";
                setInstruction(cameraMessage.textContent);
                speak("Identity verification failed. Please face the camera again.", true);
                return;
            } finally {
                identityVerificationRunning = false;
            }
            return;
        }
        const metrics = getPoseMetrics(faces[0]);
        latestPoseMetrics = metrics;
        observePose(metrics);
        if (now - lastQualityCheckAt > 350) {
            lastQualityCheckAt = now;
            latestQualityGood = qualityChecks(metrics, video);
        }
        if (!latestQualityGood) return;
        if (videoWorkflowStarted && !videoWorkflowRunning) void runVideoWorkflow();
    } finally {
        processingFrame = false;
    }
}

function poseMatches(stage, metrics) {
    if (!metrics) return false;
    if (stage === "FRONT") return Math.abs(metrics.yaw) < 0.09 && metrics.pitch >= 0.30 && metrics.pitch <= 0.43;
    if (stage === "LEFT") return metrics.yaw > 0.10;
    if (stage === "RIGHT") return metrics.yaw < -0.10;
    if (stage === "UP") return metrics.pitch < 0.29;
    if (stage === "DOWN") return metrics.pitch > 0.44;
    return false;
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function countdownFor(movement) {
    instruction.textContent = movement.name;
    speak(movement.instruction, true);
    for (const tick of [3, 2, 1]) {
        if (stopWorkflow) throw new Error("Recording cancelled");
        instruction.textContent = movement.name + " — " + tick;
        await sleep(1000);
    }
}

async function waitForVerifiedPose(stage, timeoutMs = 30000) {
    const started = performance.now();
    let stableFrames = 0;
    while (running && !stopWorkflow && performance.now() - started < timeoutMs) {
        if (identityVerifiedAt && performance.now() - identityVerifiedAt < IDENTITY_RECHECK_MS * 2
            && poseMatches(stage, latestPoseMetrics)) stableFrames++;
        else stableFrames = 0;
        if (stableFrames >= 4) return;
        await sleep(120);
    }
    throw new Error("Movement was not verified. Capture stopped safely; please try again.");
}

async function uploadCompletedVideo(blob, manifest) {
    if (!captureOwner) throw new Error("Student registration is missing.");
    const sessionId = crypto.randomUUID();
    const extension = blob.type.startsWith("video/mp4") ? ".mp4" : ".webm";
    const filename = sessionId + extension;
    const credentials = {email:captureOwner.email, mobile:captureOwner.mobile};
    const signed = await apiJson("/face-capture/" + encodeURIComponent(registeredUSN) + "/video-session", {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({...credentials, session_id:sessionId, filename})
    });
    try {
        const supabase = await getBrowserSupabaseClient();
        let lastError;
        for (let attempt = 0; attempt < 3; attempt++) {
            const {error} = await supabase.storage.from(signed.bucket).uploadToSignedUrl(
                signed.path, signed.token, new File([blob], filename, {type:blob.type.split(";")[0]}),
                {contentType:blob.type.split(";")[0], upsert:false}
            );
            if (!error) { lastError = null; break; }
            lastError = error;
            await sleep(500 * (attempt + 1));
        }
        if (lastError) throw new Error("Video upload failed: " + lastError.message);
        const completed = await apiJson("/face-capture/" + encodeURIComponent(registeredUSN) + "/video-session/complete", {
            method:"POST", headers:{"Content-Type":"application/json"},
            body:JSON.stringify({...credentials, session_id:sessionId, manifest})
        });
        return {sessionId, filename, status:completed.processing_status};
    } catch (error) {
        await apiJson("/face-capture/" + encodeURIComponent(registeredUSN) + "/video-session/fail", {
            method:"POST", headers:{"Content-Type":"application/json"},
            body:JSON.stringify({...credentials, session_id:sessionId, error_message:error.message || "Video upload failed"})
        }).catch(() => {});
        throw error;
    }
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
    mediaRecorder = new MediaRecorder(stream, {mimeType});
    mediaRecorder.ondataavailable = event => { if (event.data && event.data.size) recordedChunks.push(event.data); };
    mediaRecorder.start(1000);
    videoStatusText.textContent = "Recording: One continuous video";
    try {
        for (let index = 0; index < MOVEMENT_SEQUENCE.length; index++) {
            const movement = MOVEMENT_SEQUENCE[index];
            if (index > 0) manifest[index - 1].end_seconds = (performance.now() - startedAt) / 1000;
            document.querySelectorAll(".movement-row[data-stage]").forEach(row => {
                row.classList.toggle("is-active", row.dataset.stage === movement.stage);
            });
            await countdownFor(movement);
            const startSeconds = (performance.now() - startedAt) / 1000;
            videoStatusText.textContent = "Recording — verifying " + movement.name;
            await waitForVerifiedPose(movement.stage);
            completedMovementStages.add(movement.stage);
            videoStatusText.textContent = movement.name + " movement verified";
            setProgress();
            manifest.push({movement:movement.name, start_seconds:startSeconds, end_seconds:null,
                command_at_seconds:(performance.now() - startedAt) / 1000});
        }
        manifest[manifest.length - 1].end_seconds = (performance.now() - startedAt) / 1000;
        const recorderStopped = new Promise(resolve => mediaRecorder.addEventListener("stop", resolve, {once:true}));
        if (mediaRecorder.state !== "inactive") mediaRecorder.stop();
        await recorderStopped;
        const blob = new Blob(recordedChunks, {type:mimeType.split(";")[0]});
        running = false;
        stopCameraTracks();
        videoStatusText.textContent = "Uploading original recording…";
        cameraMessage.textContent = "Video recorded. Uploading to private storage.";
        const uploadResult = await uploadCompletedVideo(blob, manifest);
        videoStatusText.textContent = uploadResult.status === "processing" ? "Processing" : "Uploaded — processing pending";
        for (let attempt = 0; uploadResult.status === "processing" && attempt < 200; attempt++) {
            await sleep(3000);
            const status = await apiJson("/face-capture/" + encodeURIComponent(registeredUSN) + "/video-session/status", {
                method:"POST", headers:{"Content-Type":"application/json"},
                body:JSON.stringify({...captureOwner, session_id:uploadResult.sessionId, filename:uploadResult.filename})
            });
            videoStatusText.textContent = status.processing_status;
            if (["completed", "failed"].includes(status.processing_status)) {
                uploadResult.status = status.processing_status;
                if (status.error_message) cameraMessage.textContent = status.error_message;
                break;
            }
        }
        setInstruction(uploadResult.status === "completed"
            ? "Movement video processing completed."
            : "Original video is stored. Processing status: " + uploadResult.status + ".");
    } catch (error) {
        if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
        videoStatusText.textContent = "Failed: " + (error.message || "recording error");
        cameraMessage.textContent = error.message || "Recording could not be completed.";
        setInstruction("Recording paused. Please restart when ready.");
    } finally {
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
        cameraMessage.textContent = "Starting camera and checking saved images...";
        const statusPromise = refreshCaptureStatus();
        const cameraPromise = navigator.mediaDevices.getUserMedia({
            video:{facingMode:{ideal:cameraFacing.value || "user"}, width:{ideal:640}, height:{ideal:480}},
            audio:false
        });
        const [statusResult, cameraResult] = await Promise.allSettled([statusPromise, cameraPromise.then(async value => {
            stream = value;
            video.srcObject = value;
            await video.play();
        })]);
        if (cameraResult.status === "rejected") throw cameraResult.reason;
        if (statusResult.status === "rejected") throw statusResult.reason;
        const status = statusResult.value;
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
        setInstruction("Verifying registered participant…", true);
        setProgress();
        detectLoop();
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
    count = 0;
    savedNames = new Set();
    setProgress();
    refreshCaptureStatus().then(status => {
        if (status.complete) {
            setInstruction("Your face registration is complete. Start a guided movement video when ready.");
            cameraMessage.textContent = "Ready to record a separate movement video.";
            startButton.disabled = false;
        } else {
            cameraMessage.textContent = status.image_count
                ? "Resuming from " + status.image_count + " images saved in private storage."
                : "Ready to capture face images.";
            startButton.disabled = false;
        }
    }).catch(error => {
        showError(error);
        startButton.disabled = true;
    });
}

voiceGuidance.addEventListener("change", () => {
    if (!voiceGuidance.checked) cancelVoice();
    else if (running) speak("Follow the movement shown on screen.");
});
startButton.addEventListener("click", startCamera);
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
