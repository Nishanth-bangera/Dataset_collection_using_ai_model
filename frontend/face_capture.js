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
const registeredUSN = (localStorage.getItem("registeredUSN") || "").trim().toUpperCase();
const API_BASE_URL = window.location.port === "5500" ? "http://127.0.0.1:8000" : "";
const IMAGE_LIMIT = 45;
const STAGES = [
    {key:"FRONT", count:5, instruction:"Please look straight at the camera.", hint:"Look straight", confirmation:"Good! Your straight-on images have been captured."},
    {key:"LEFT", count:8, instruction:"Slowly turn your head towards the left.", hint:"Slowly move your face towards the left", confirmation:"Good! Your left angle images have been captured."},
    {key:"RIGHT", count:8, instruction:"Now slowly turn your head towards the right.", hint:"Slowly move your face towards the right", confirmation:"Good! Your right angle images have been captured."},
    {key:"UP", count:8, instruction:"Slowly move your head upwards.", hint:"Slowly move your face up", confirmation:"Good! Your upward angle images have been captured."},
    {key:"DOWN", count:8, instruction:"Now slowly move your head downwards.", hint:"Slowly move your face down", confirmation:"Good! Your downward angle images have been captured."},
    {key:"DEPTH", count:8, instruction:"Move slightly closer to the camera and then move back.", hint:"Move slightly closer, then move back", confirmation:"Good! Your closer and farther images have been captured."}
];
const STAGE_LIMITS = STAGES.reduce((sum, stage) => sum + stage.count, 0);

let stream = null;
let faceLandmarker = null;
let running = false;
let busy = false;
let count = 0;
let stageIndex = 0;
let savedNames = new Set();
let neutralPitch = null;
let neutralPitchSamples = [];
let browserSupabasePromise = null;
let lastSpokenText = "";
let lastSpokenAt = 0;
let voiceQueue = [];
let voiceActive = false;
let lastAcceptedMetrics = null;
let lastAcceptedFingerprint = null;
let lastCaptureAt = 0;
let depthBaseline = null;
let retryAfter = 0;
let faceMissingSpokenAt = 0;
let lastQualityPromptAt = 0;

let captureOwner = null;
try {
    captureOwner = JSON.parse(sessionStorage.getItem("faceCaptureOwner") || "null");
} catch {
    captureOwner = null;
}

function stageForSavedImages(names) {
    let firstMissing = IMAGE_LIMIT + 1;
    for (let number = 1; number <= IMAGE_LIMIT; number++) {
        if (!names.has("image_" + String(number).padStart(3, "0") + ".jpg")) {
            firstMissing = number;
            break;
        }
    }
    if (firstMissing > IMAGE_LIMIT) return STAGES.length;
    let firstInStage = 1;
    for (let index = 0; index < STAGES.length; index++) {
        firstInStage += STAGES[index].count;
        if (firstMissing < firstInStage) return index;
    }
    return STAGES.length;
}

function stageCount() {
    if (stageIndex >= STAGES.length) return 0;
    let start = 1;
    for (let index = 0; index < stageIndex; index++) start += STAGES[index].count;
    const end = start + STAGES[stageIndex].count;
    let stageSaved = 0;
    for (let number = start; number < end; number++) {
        if (savedNames.has("image_" + String(number).padStart(3, "0") + ".jpg")) stageSaved++;
    }
    return stageSaved;
}

function setProgress() {
    const safeCount = Math.min(count, IMAGE_LIMIT);
    const percent = Math.round(safeCount / IMAGE_LIMIT * 100);
    progressFill.style.width = percent + "%";
    progressText.textContent = percent + "% Completed";
    progressTrack.setAttribute("aria-valuenow", String(percent));
    captureCountText.textContent = "Images captured: " + safeCount + "/" + IMAGE_LIMIT;
    remainingCountText.textContent = "Images remaining: " + (IMAGE_LIMIT - safeCount);
    stageProgress.textContent = safeCount >= IMAGE_LIMIT
        ? "All 6 capture stages complete"
        : "Stage " + (stageIndex + 1) + " of 6 — " + STAGES[stageIndex].key + " (" + stageCount() + "/" + STAGES[stageIndex].count + ")";
    document.querySelectorAll(".pose-status[data-stage]").forEach(item => {
        const index = STAGES.findIndex(stage => stage.key === item.dataset.stage);
        item.classList.toggle("is-complete", index >= 0 && index < stageIndex);
        item.classList.toggle("is-active", index === stageIndex && safeCount < IMAGE_LIMIT);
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

function stagePrompt(index, repeat = false) {
    if (index >= STAGES.length) return;
    const stage = STAGES[index];
    const prompt = stage.key === "FRONT"
        ? "Please look straight at the camera. Blink naturally and make a small smile."
        : stage.instruction;
    setInstruction(repeat ? "Please follow the instruction and move slowly. " + prompt : prompt, true, repeat);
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
    stageIndex = stageForSavedImages(savedNames);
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

async function storeCapturedBlob(blob) {
    let nextNumber = 1;
    while (nextNumber <= IMAGE_LIMIT && savedNames.has("image_" + String(nextNumber).padStart(3, "0") + ".jpg")) nextNumber++;
    const filename = "image_" + String(nextNumber).padStart(3, "0") + ".jpg";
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
    const previousStage = stageIndex;
    stageIndex = stageForSavedImages(savedNames);
    lastAcceptedMetrics = null;
    lastAcceptedFingerprint = null;
    lastCaptureAt = performance.now();
    setProgress();
    if (stageIndex > previousStage && stageIndex < STAGES.length) {
        speak(STAGES[previousStage].confirmation, true);
        window.setTimeout(() => { if (running) stagePrompt(stageIndex); }, 900);
    } else if (count === IMAGE_LIMIT) {
        running = false;
        stopCameraTracks();
        setInstruction("Congratulations! Your face registration has been completed successfully.", true, true);
        cameraMessage.textContent = "All 45 images have been confirmed in private storage.";
        startButton.disabled = true;
        stopButton.disabled = true;
    } else {
        setInstruction("Captured " + stageCount() + "/" + STAGES[stageIndex].count + " for this angle. " + STAGES[stageIndex].instruction);
    }
}

async function loadFaceModel() {
    instruction.textContent = "Loading face detection model...";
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

function detectHeadPosition(metrics) {
    const verticalDelta = metrics.pitch - (neutralPitch === null ? 0.365 : neutralPitch);
    if (metrics.yaw < -0.15) return "RIGHT";
    if (metrics.yaw > 0.15) return "LEFT";
    if (verticalDelta < -0.045) return "UP";
    if (verticalDelta > 0.045) return "DOWN";
    return "FRONT";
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
    const canvas = document.createElement("canvas");
    canvas.width = 8;
    canvas.height = 8;
    const context = canvas.getContext("2d", {willReadFrequently:true});
    context.drawImage(source, 0, 0, 8, 8);
    const pixels = context.getImageData(0, 0, 8, 8).data;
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
        faceStatus.textContent = "Face: Too far away — move closer";
        return false;
    }
    if (metrics.width > 0.82 || metrics.height > 0.9) {
        faceStatus.textContent = "Face: Too close — move back";
        return false;
    }
    if (!checkLighting(source) || !checkBlur(source)) return false;
    return true;
}

function checkLighting(source) {
    const canvas = document.createElement("canvas");
    canvas.width = 80;
    canvas.height = 60;
    const context = canvas.getContext("2d", {willReadFrequently:true});
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let brightness = 0;
    for (let index = 0; index < data.length; index += 4) brightness += (data[index] + data[index + 1] + data[index + 2]) / 3;
    const average = brightness / (data.length / 4);
    const good = average >= 55 && average <= 245;
    lightStatus.textContent = good ? "Lighting: Good" : (average < 55 ? "Lighting: Too dark" : "Lighting: Too bright");
    lightStatus.style.color = good ? "green" : "red";
    return good;
}

function checkBlur(source) {
    const canvas = document.createElement("canvas");
    canvas.width = 80;
    canvas.height = 60;
    const context = canvas.getContext("2d", {willReadFrequently:true});
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const gray = new Float32Array(80 * 60);
    for (let i = 0; i < gray.length; i++) {
        const j = i * 4;
        gray[i] = 0.299 * pixels[j] + 0.587 * pixels[j + 1] + 0.114 * pixels[j + 2];
    }
    let sum = 0;
    let squares = 0;
    let samples = 0;
    for (let y = 1; y < 59; y++) {
        for (let x = 1; x < 79; x++) {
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

function stageTargetSatisfied(stage, metrics) {
    const position = detectHeadPosition(metrics);
    if (stage.key === "DEPTH") {
        const targetCloser = stageCount() % 2 === 0;
        if (depthBaseline === null) depthBaseline = metrics.width;
        return targetCloser ? metrics.width >= depthBaseline * 1.045 : metrics.width <= depthBaseline * 0.955;
    }
    return position === stage.key;
}

function shouldCapture(metrics, fingerprint, now) {
    if (now - lastCaptureAt < 500) return false;
    if (!lastAcceptedMetrics) return true;
    const poseDelta = poseDiversity(lastAcceptedMetrics, metrics);
    const frameDelta = fingerprintDifference(lastAcceptedFingerprint, fingerprint);
    if (STAGES[stageIndex].key === "FRONT") return poseDelta >= 0.018 || frameDelta >= 0.035;
    return poseDelta >= 0.018 && frameDelta >= 0.018;
}

async function processFrame() {
    if (!running || busy || video.readyState < 2 || count >= IMAGE_LIMIT || performance.now() < retryAfter) return;
    busy = true;
    try {
        const result = faceLandmarker.detectForVideo(video, performance.now());
        const faces = result.faceLandmarks || [];
        if (faces.length === 0) {
            faceStatus.textContent = "Face: Not detected";
            if (performance.now() - faceMissingSpokenAt > 7000) {
                speak("Your face is not visible. Please position your face in front of the camera.");
                faceMissingSpokenAt = performance.now();
            }
            return;
        }
        if (faces.length > 1) {
            faceStatus.textContent = "Multiple faces detected";
            if (performance.now() - lastQualityPromptAt > 6500) {
                speak("Only one student should be visible in the camera.", true);
                lastQualityPromptAt = performance.now();
            }
            return;
        }

        faceStatus.textContent = "Face: Detected";
        const metrics = getPoseMetrics(faces[0]);
        if (!qualityChecks(metrics, video)) {
            if (performance.now() - lastQualityPromptAt > 6000) {
                speak(blurStatus.textContent.includes("Blurry")
                    ? "Please stay steady. The image is not clear."
                    : "Please move your face into the guide and check the lighting.");
                lastQualityPromptAt = performance.now();
            }
            return;
        }
        if (neutralPitch === null) {
            neutralPitchSamples.push(metrics.pitch);
            setInstruction("Look straight at the camera to calibrate (" + neutralPitchSamples.length + "/15)");
            if (neutralPitchSamples.length >= 15) {
                neutralPitchSamples.sort((a, b) => a - b);
                neutralPitch = neutralPitchSamples[Math.floor(neutralPitchSamples.length / 2)];
                neutralPitchSamples = [];
                stageIndex = stageForSavedImages(savedNames);
                stagePrompt(stageIndex);
            }
            return;
        }

        if (stageIndex >= STAGES.length) return;
        const stage = STAGES[stageIndex];
        if (!stageTargetSatisfied(stage, metrics)) {
            if (performance.now() - lastQualityPromptAt > 7000) {
                stagePrompt(stageIndex, true);
                lastQualityPromptAt = performance.now();
            }
            return;
        }

        const fingerprint = frameFingerprint(video);
        if (!shouldCapture(metrics, fingerprint, performance.now())) {
            if (performance.now() - lastQualityPromptAt > 8000) {
                stagePrompt(stageIndex, true);
                lastQualityPromptAt = performance.now();
            }
            return;
        }
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.92));
        if (!blob) throw new Error("Could not prepare this image. Please try again.");
        const previousStageIndex = stageIndex;
        await storeCapturedBlob(blob);
        if (stageIndex === previousStageIndex) {
            lastAcceptedMetrics = metrics;
            lastAcceptedFingerprint = fingerprint;
        }
        lastCaptureAt = performance.now();
        if (count < IMAGE_LIMIT) cameraMessage.textContent = "Saved image " + count + " of " + IMAGE_LIMIT + " to private storage.";
    } catch (error) {
        cameraMessage.textContent = error.message || "Image could not be saved. Retrying when a suitable frame appears.";
        retryAfter = performance.now() + 1500;
        try {
            const status = await refreshCaptureStatus();
            if (status.complete) {
                running = false;
                stopCameraTracks();
                setInstruction("Congratulations! Your face registration has been completed successfully.", true, true);
            }
        } catch {}
        if (error.message && error.message.includes("403")) {
            running = false;
            stopCameraTracks();
        }
        console.error("Face capture frame failed", error);
    } finally {
        busy = false;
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
    startButton.disabled = count >= IMAGE_LIMIT || !captureOwner;
    cameraFacing.disabled = false;
}

async function startCamera() {
    if (running || count >= IMAGE_LIMIT) return;
    if (!captureOwner || !captureOwner.email || !captureOwner.mobile) {
        showError(new Error("Return to registration and submit the student's details before starting face capture."));
        return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        showError(new Error("This browser does not support camera access. Use a current browser over HTTPS or localhost."));
        return;
    }
    try {
        startButton.disabled = true;
        cameraMessage.textContent = "Checking saved images and requesting camera permission...";
        const status = await refreshCaptureStatus();
        if (status.complete) {
            setInstruction("Your registration and face data have already been completed successfully. You cannot register again.");
            cameraMessage.textContent = "Face registration is already complete.";
            return;
        }
        stream = await navigator.mediaDevices.getUserMedia({
            video:{facingMode:{ideal:cameraFacing.value || "user"}, width:{ideal:1280}, height:{ideal:720}},
            audio:false
        });
        video.srcObject = stream;
        await video.play();
        for (const track of stream.getVideoTracks()) {
            track.addEventListener("ended", () => {
                if (running) {
                    running = false;
                    cameraMessage.textContent = "Camera disconnected. Saved images are safe; start the camera to resume.";
                    stopCameraTracks();
                }
            }, {once:true});
        }
        if (!faceLandmarker) await loadFaceModel();
        running = true;
        busy = false;
        neutralPitch = null;
        neutralPitchSamples = [];
        lastAcceptedMetrics = null;
        lastAcceptedFingerprint = null;
        startButton.disabled = true;
        stopButton.disabled = false;
        cameraFacing.disabled = true;
        cameraMessage.textContent = "Camera active. Keep one face inside the guide.";
        stageIndex = stageForSavedImages(savedNames);
        stagePrompt(stageIndex);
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
    count = 0;
    savedNames = new Set();
    stageIndex = 0;
    setProgress();
    refreshCaptureStatus().then(status => {
        if (status.complete) {
            setInstruction("Your registration and face data have already been completed successfully. You cannot register again.");
            cameraMessage.textContent = "Face registration is already complete.";
            startButton.disabled = true;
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
    else if (running) stagePrompt(stageIndex, true);
});
startButton.addEventListener("click", startCamera);
stopButton.addEventListener("click", () => {
    running = false;
    cancelVoice();
    stopCameraTracks();
    cameraMessage.textContent = "Camera stopped. Saved images are safe; start again to resume.";
});
cameraFacing.addEventListener("change", async () => {
    if (!running || busy) return;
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
