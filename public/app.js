const $ = id => document.getElementById(id);
let me = null;
let chosenFile = null;
let uploadPaused = false;
let uploadController = null;
let authMode = "login";

const toast = msg => {
    const t = $("toast");
    if (!t) return;
    t.textContent = msg;
    t.classList.add("show");
    setTimeout(() => t.classList.remove("show"), 2600);
};

const fmt = n =>
    n < 1024 * 1024
        ? `${(n / 1024).toFixed(1)} KB`
        : `${(n / 1024 / 1024).toFixed(2)} MB`;

async function api(url, opts = {}) {
    const r = await fetch(url, {
        credentials: "same-origin",
        ...opts
    });

    let d = {};
    try {
        d = await r.json();
    } catch {}

    if (!r.ok) {
        throw new Error(d.error || "Request failed");
    }

    return d;
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    }[c]));
}

// ---------------- AUTHENTICATION ----------------

async function refreshMe() {
    const d = await api("/api/me");
    me = d.user;
    renderAccount();
    renderActivity();
}

function renderAccount() {
    const a = $("accountArea");
    if (!a) return;

    a.innerHTML = me
        ? `<span class="user-pill">${escapeHtml(me.email)}</span>
           <button class="btn btn-ghost" id="logoutBtn">Log out</button>`
        : `<button class="btn btn-ghost" id="loginOpen">Log in</button>
           <button class="btn btn-primary" id="signupOpen">Get started ↗</button>`;
}

function openAuth(mode) {
    const modal = $("authModal");
    if (!modal) {
        console.error("Authentication modal not found.");
        toast("Login window could not be opened.");
        return;
    }

    authMode = mode;

    $("authTitle").textContent =
        mode === "login"
            ? "Welcome back."
            : "Create your Droply space.";

    $("authSubtitle").textContent =
        mode === "login"
            ? "Log in to manage your transfers."
            : "One account. All your transfers.";

    $("authSubmit").textContent =
        mode === "login"
            ? "Log in ↗"
            : "Create account ↗";

    $("authSwitch").innerHTML =
        mode === "login"
            ? `New to Droply? <button type="button" class="text-button" id="switchMode">Create an account</button>`
            : `Already have an account? <button type="button" class="text-button" id="switchMode">Log in</button>`;

    $("authError").textContent = "";
    modal.classList.remove("hidden");

    $("switchMode").onclick = () =>
        openAuth(mode === "login" ? "register" : "login");
}

// Event delegation: works even when account buttons are recreated.
document.addEventListener("click", async e => {
    if (e.target.closest("#loginOpen")) {
        openAuth("login");
    }

    if (e.target.closest("#signupOpen")) {
        openAuth("register");
    }

    if (e.target.closest("#activityLogin")) {
        openAuth("login");
    }

    if (e.target.closest("#logoutBtn")) {
        try {
            await api("/api/logout", { method: "POST" });
            me = null;
            renderAccount();
            renderActivity();
            toast("Logged out safely.");
        } catch (err) {
            toast(err.message);
        }
    }
});

function closeAuth() {
    $("authModal")?.classList.add("hidden");
}

function setupAuthentication() {
    $("modalClose")?.addEventListener("click", closeAuth);

    $("authModal")?.addEventListener("click", e => {
        if (e.target === $("authModal")) closeAuth();
    });

    $("authForm")?.addEventListener("submit", async e => {
        e.preventDefault();
        $("authError").textContent = "";

        try {
            const d = await api(`/api/${authMode}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    email: $("authEmail").value,
                    password: $("authPassword").value
                })
            });

            me = d.user;
            closeAuth();
            renderAccount();
            renderActivity();

            toast(
                authMode === "login"
                    ? "Welcome back!"
                    : "Your Droply account is ready!"
            );
        } catch (err) {
            $("authError").textContent = err.message;
        }
    });
}

// ---------------- FILE SELECTION ----------------

function setFile(f) {
    if (!f) return;

    if (f.size > 500 * 1024 * 1024) {
        toast("That file is over the 500 MB limit.");
        return;
    }

    chosenFile = f;

    $("selectedName").textContent = f.name;
    $("selectedSize").textContent = fmt(f.size);

    $("selectedFile").classList.remove("hidden");
    $("dropzone").classList.add("hidden");

    $("uploadBtn").disabled = false;
    $("uploadBtn").textContent = "Start secure upload ↗";
}

function setupFileSelection() {
    $("browseBtn")?.addEventListener("click", () => {
        $("fileInput").click();
    });

    $("dropzone")?.addEventListener("click", e => {
        if (!e.target.closest("#browseBtn")) {
            $("fileInput").click();
        }
    });

    $("fileInput")?.addEventListener("change", e => {
        setFile(e.target.files[0]);
    });

    $("removeFile")?.addEventListener("click", () => {
        chosenFile = null;
        $("fileInput").value = "";

        $("selectedFile").classList.add("hidden");
        $("dropzone").classList.remove("hidden");

        $("uploadBtn").disabled = true;
        $("uploadBtn").textContent = "Choose a file to begin ↗";
    });

    const dropzone = $("dropzone");
    if (!dropzone) return;

    ["dragenter", "dragover"].forEach(n => {
        dropzone.addEventListener(n, e => {
            e.preventDefault();
            dropzone.classList.add("drag");
        });
    });

    ["dragleave", "drop"].forEach(n => {
        dropzone.addEventListener(n, e => {
            e.preventDefault();
            dropzone.classList.remove("drag");
        });
    });

    dropzone.addEventListener("drop", e => {
        setFile(e.dataTransfer.files[0]);
    });
}

// ---------------- UPLOAD SYSTEM ----------------

function updateProgress(done, total) {
    const pct = total ? Math.round(done / total * 100) : 0;

    $("progressBar").style.width = pct + "%";
    $("progressPct").textContent = pct + "%";
    $("progressDetail").textContent =
        `${fmt(done)} of ${fmt(total)} uploaded`;
}

function pauseUpload() {
    uploadPaused = true;
    uploadController?.abort();

    $("progressTitle").textContent =
        "Upload paused — your completed chunks are saved.";

    $("pauseBtn").textContent = "Resume upload";
}

async function uploadFile(resume = false) {
    if (!me) {
        openAuth("login");
        toast("Log in before uploading.");
        return;
    }

    if (!chosenFile) return;

    uploadPaused = false;

    $("progressWrap").classList.remove("hidden");
    $("uploadBtn").disabled = true;
    $("pauseBtn").classList.remove("hidden");
    $("pauseBtn").textContent = "Pause upload";
    $("pauseBtn").onclick = pauseUpload;

    try {
        let state;

        if (resume && window.activeUploadId) {
            state = await api(
                `/api/uploads/${window.activeUploadId}/status`
            );
        } else {
            state = await api("/api/uploads/init", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    name: chosenFile.name,
                    size: chosenFile.size,
                    type: chosenFile.type
                })
            });

            window.activeUploadId = state.id;
        }

        const chunkSize = state.chunk_size || state.chunkSize;

        if (!chunkSize || !state.total_chunks) {
            throw new Error("Invalid upload information received.");
        }

        const received = new Set(
            (state.received_chunks || state.receivedChunks || [])
                .map(Number)
        );

        let done = 0;

        for (let i = 0; i < state.total_chunks; i++) {
            const start = i * chunkSize;
            const end = Math.min(chosenFile.size, start + chunkSize);

            if (received.has(i)) {
                done += end - start;
                updateProgress(done, chosenFile.size);
                continue;
            }

            if (uploadPaused) throw new Error("Upload paused.");

            const blob = chosenFile.slice(start, end);

            uploadController = new AbortController();

            const resp = await fetch(
                `/api/uploads/${state.id}/chunks/${i}`,
                {
                    method: "PUT",
                    body: blob,
                    signal: uploadController.signal
                }
            );

            const data = await resp.json();

            if (!resp.ok) {
                throw new Error(data.error || "Chunk upload failed.");
            }

            done += blob.size;
            updateProgress(done, chosenFile.size);

            $("progressTitle").textContent =
                "Sending your file…";
        }

        const completed = await api(
            `/api/uploads/${state.id}/complete`,
            { method: "POST" }
        );

        $("progressBar").style.width = "100%";
        $("progressPct").textContent = "100%";

        $("progressTitle").textContent =
            "Your file made it! ✨";

        $("progressDetail").textContent =
            "Upload complete · SHA-256 integrity hash generated";

        $("pauseBtn").classList.add("hidden");

        $("uploadBtn").disabled = false;
        $("uploadBtn").textContent = "Upload another file ↗";

        showShareCode(completed);

        window.activeUploadId = null;

        renderActivity();
        toast("Upload complete! Your code is ready.");

    } catch (err) {
        if (err.name === "AbortError" || uploadPaused) {
            $("progressTitle").textContent =
                "Upload paused — your completed chunks are saved.";
            return;
        }

        $("progressTitle").textContent = "Upload needs attention";
        $("progressDetail").textContent = err.message;

        $("uploadBtn").disabled = false;
        $("uploadBtn").textContent = "Resume upload ↻";

        toast(err.message);
    }
}

function showShareCode(d) {
    const box = document.createElement("div");
    box.className = "retrieval-result";

    box.innerHTML = `
        <b>✦ Your Drop Code</b>
        <div style="font:700 24px 'Space Grotesk';letter-spacing:2px;color:#c5adff;margin:8px 0">
            ${escapeHtml(d.shareCode)}
        </div>
        <button class="btn btn-glass btn-small" id="copyCode">
            Copy code
        </button>
        <small style="display:block;color:#aaa;margin-top:8px">
            Expires ${new Date(d.expiresAt).toLocaleString()}
        </small>
    `;

    $("progressWrap").appendChild(box);

    $("copyCode").onclick = async () => {
        try {
            await navigator.clipboard.writeText(d.shareCode);
            toast("Sharing code copied!");
        } catch {
            toast("Unable to copy code. Please copy it manually.");
        }
    };
}

function setupUploadButton() {
    $("uploadBtn")?.addEventListener("click", () => {
        if (
            $("uploadBtn").textContent.toLowerCase().includes("resume") &&
            window.activeUploadId
        ) {
            uploadFile(true);
        } else {
            uploadFile(false);
        }
    });

    $("pauseBtn")?.addEventListener("click", pauseUpload);
}

// ---------------- FILE RETRIEVAL ----------------

function setupRetrieval() {
    $("findBtn")?.addEventListener("click", async () => {
        const code = $("shareCode").value.trim().toUpperCase();

        if (!code) {
            toast("Enter a sharing code first.");
            return;
        }

        const box = $("retrievalResult");
        box.classList.remove("hidden");
        box.textContent = "Looking for your file…";

        try {
            const d = await api(
                `/api/retrieve/${encodeURIComponent(code)}`
            );

            const f = d.file;

            box.innerHTML = `
                <b>✦ File found!</b>
                <div style="font-weight:700;margin:8px 0">
                    ${escapeHtml(f.name)}
                </div>
                <small>
                    ${fmt(f.size)} · Expires
                    ${new Date(f.expiresAt).toLocaleString()}
                </small>
                <br>
                <a href="/api/retrieve/${encodeURIComponent(code)}/download">
                    Download file ↓
                </a>
            `;
        } catch (e) {
            box.textContent = e.message;
        }
    });

    $("shareCode")?.addEventListener("input", e => {
        let v = e.target.value
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, "");

        if (v.startsWith("DRP")) v = v.slice(3);

        e.target.value = v.length
            ? "DRP-" + v.slice(0, 4) +
              (v.length > 4 ? "-" + v.slice(4, 8) : "")
            : "";
    });
}

// ---------------- TRANSFER HISTORY ----------------

async function renderActivity() {
    const c = $("activityContent");
    if (!c) return;

    if (!me) {
        c.className = "activity-empty";

        c.innerHTML = `
            <div class="empty-icon">✧</div>
            <h3>Your transfer story starts here.</h3>
            <p>
                Log in to see files you've shared,
                manage access and revisit your history.
            </p>
            <button class="btn btn-glass" id="activityLogin">
                Log in to continue
            </button>
        `;

        return;
    }

    try {
        const d = await api("/api/files/mine");

        if (!d.files.length) {
            c.className = "activity-empty";

            c.innerHTML = `
                <div class="empty-icon">✧</div>
                <h3>No transfers yet.</h3>
                <p>Your first shared file will appear here.</p>
            `;

            return;
        }

        c.className = "file-list";

        c.innerHTML = d.files.map(f => `
            <div class="file-row">
                <span class="file-symbol">▤</span>

                <div class="file-meta">
                    <b>${escapeHtml(f.original_name)}</b>
                    <small>
                        ${fmt(Number(f.total_size))} ·
                        ${new Date(f.created_at).toLocaleString()}
                    </small>
                </div>

                <span class="status ${f.revoked_at ? "revoked" : ""}">
                    ${
                        f.revoked_at
                            ? "Revoked"
                            : f.status === "complete"
                                ? "Shared"
                                : "Uploading"
                    }
                </span>

                <div class="actions">
                    ${
                        f.share_code && !f.revoked_at
                            ? `
                                <button class="btn btn-glass btn-small"
                                    data-copy="${escapeHtml(f.share_code)}">
                                    Copy code
                                </button>

                                <button class="btn btn-ghost btn-small"
                                    data-revoke="${escapeHtml(f.id)}">
                                    Revoke
                                </button>
                            `
                            : ""
                    }
                </div>
            </div>
        `).join("");

        c.querySelectorAll("[data-copy]").forEach(b => {
            b.onclick = async () => {
                try {
                    await navigator.clipboard.writeText(b.dataset.copy);
                    toast("Code copied!");
                } catch {
                    toast("Unable to copy code.");
                }
            };
        });

        c.querySelectorAll("[data-revoke]").forEach(b => {
            b.onclick = async () => {
                if (!confirm("Revoke access to this file?")) return;

                try {
                    await api(
                        `/api/files/${b.dataset.revoke}/revoke`,
                        { method: "POST" }
                    );

                    await renderActivity();
                    toast("Sharing access revoked.");
                } catch (e) {
                    toast(e.message);
                }
            };
        });

    } catch (e) {
        c.textContent = e.message;
    }
}

// ---------------- INITIALIZE APP ----------------

function initializeDroply() {
    setupAuthentication();
    setupFileSelection();
    setupUploadButton();
    setupRetrieval();

    $("refreshActivity")?.addEventListener(
        "click",
        renderActivity
    );

    refreshMe().catch(err => {
        console.error("Account loading failed:", err);
        me = null;
        renderAccount();
        renderActivity();
    });
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initializeDroply);
} else {
    initializeDroply();
}
