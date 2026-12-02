
const form = document.getElementById("registrationForm");
const message = document.getElementById("message");
const submitBtn = document.getElementById("submitBtn");
const API_BASE_URL = window.location.port === "5500"
    ? "http://127.0.0.1:8000"
    : "";

async function readApiResponse(response) {
    const responseText = await response.text();
    let result;
    try {
        result = responseText ? JSON.parse(responseText) : {};
    } catch {
        result = {detail: responseText || "The server returned an empty response."};
    }
    if (!response.ok) {
        throw new Error(result.detail || ("Request failed (" + response.status + ")."));
    }
    return result;
}

form.addEventListener("submit", async function(event) {
    event.preventDefault();

    const studentData = {
        name: document.getElementById("name").value.trim(),
        usn: document.getElementById("usn").value.trim(),
        email: document.getElementById("email").value.trim(),
        mobile: document.getElementById("mobile").value.trim()
    };

    submitBtn.disabled = true;
    message.textContent = "Registering student...";

    try {
        const response = await fetch(
            `${API_BASE_URL}/register`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                body: JSON.stringify(studentData)
            }
        );

        const result = await readApiResponse(response);

        if (result.dataset_completed) {
            message.textContent = "Your registration and face data have already been completed successfully. You cannot register again.";
            message.style.color = "green";
            return;
        }

        localStorage.setItem("registeredUSN", result.student);
        sessionStorage.setItem("faceCaptureOwner", JSON.stringify({ name: studentData.name, email: studentData.email, mobile: studentData.mobile }));
        message.textContent = result.existing_student
            ? `Your registration details are already available, but your face registration is incomplete. Please continue your face capture. Saved images: ${result.image_count}/45. Opening face capture...`
            : "Registration successful. Opening face capture...";
        message.style.color = "green";
        window.setTimeout(() => window.location.assign("face_capture.html"), 900);

    } catch (error) {
        message.textContent = error.message;
        message.style.color = "red";

    } finally {
        submitBtn.disabled = false;
    }
});
