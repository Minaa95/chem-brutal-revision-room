const API = "/api/v1";
const $ = id => document.getElementById(id);
const tokenKey = "sakms_device_token_v1";
let token = "";
try { token = localStorage.getItem(tokenKey) || sessionStorage.getItem(tokenKey) || ""; } catch {}

let challengeId = "";
let busy = false;

async function api(path, options = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = "Bearer " + token;
  const started = performance.now();
  const response = await fetch(API + path, {
    method: options.method || "GET",
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
    cache: "no-store",
    credentials: "same-origin",
    signal: AbortSignal.timeout(25000)
  });
  $("latency").textContent = Math.round(performance.now() - started) + " ms";
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    const error = new Error(data.message || "Permintaan tidak dapat diproses.");
    error.status = response.status;
    error.code = data.error || "REQUEST_FAILED";
    throw error;
  }
  return data;
}

function message(text, type = "") {
  $("authMessage").textContent = text || "";
  $("authMessage").className = "message" + (type ? " " + type : "");
}

function setBusy(button, state, label) {
  button.disabled = state;
  if (state) {
    button.dataset.label = button.textContent;
    button.textContent = label || "Sila tunggu...";
  } else if (button.dataset.label) {
    button.textContent = button.dataset.label;
  }
}

async function healthCheck() {
  try {
    const data = await api("/health");
    $("systemDot").className = "dot" + (data.ok ? " good" : " bad");
    $("systemStatus").textContent = data.ok ? "Sistem dalam talian" : "Sistem tidak tersedia";
  } catch (error) {
    $("systemDot").className = "dot bad";
    $("systemStatus").textContent = "Tidak dapat menyambung ke sistem";
  }
}

async function requestOtp(event) {
  if (event) event.preventDefault();
  if (busy) return;
  const matric = $("matric").value.trim().toUpperCase();
  const email = $("email").value.trim().toLowerCase();
  if (!/^M[SK]\d{6,}$/.test(matric)) {
    message("Sila masukkan nombor matrik MS atau MK yang sah.", "error");
    return;
  }
  if (!email) {
    message("Sila masukkan alamat e-mel.", "error");
    return;
  }

  challengeId = "";
  $("otpPanel").hidden = false;
  $("otp").value = "";
  $("otp").focus();
  $("otpPanel").querySelector(".notice").textContent = "Meminta kod pengesahan. Ruang kod telah disediakan; sila tunggu e-mel.";
  const button = $("requestOtpButton");
  setBusy(button, true, "Menghantar kod...");
  message("Permintaan kod sedang diproses.");
  busy = true;
  try {
    const data = await api("/auth/request-otp", {
      method: "POST",
      body: { matric, email }
    });
    challengeId = data.challengeId;
    $("otpPanel").querySelector(".notice").textContent =
      "Kod pengesahan telah dihantar ke " + data.maskedEmail + ". Kod sah selama 10 minit.";
    message(data.message, "success");
  } catch (error) {
    $("otpPanel").querySelector(".notice").textContent =
      "Ruang kod kekal tersedia. " + error.message;
    message(error.message, "error");
  } finally {
    busy = false;
    setBusy(button, false);
  }
}

async function verifyOtp() {
  if (busy) return;
  if (!challengeId) {
    message("Minta kod pengesahan baharu terlebih dahulu.", "error");
    return;
  }
  const matric = $("matric").value.trim().toUpperCase();
  const email = $("email").value.trim().toLowerCase();
  const otp = $("otp").value.trim().toUpperCase();
  if (!/^[A-F0-9]{8}$/.test(otp)) {
    message("Masukkan kod 8 aksara seperti yang diterima melalui e-mel.", "error");
    return;
  }
  const button = $("verifyOtpButton");
  busy = true;
  setBusy(button, true, "Mengesahkan...");
  try {
    const data = await api("/auth/verify-otp", {
      method: "POST",
      body: { matric, email, otp, challengeId }
    });
    token = data.deviceToken;
    try { localStorage.setItem(tokenKey, token); } catch {
      try { sessionStorage.setItem(tokenKey, token); } catch {}
    }
    challengeId = "";
    await loadStudent();
    message(data.message, "success");
  } catch (error) {
    message(error.message, "error");
  } finally {
    busy = false;
    setBusy(button, false);
  }
}

async function loadStudent() {
  const data = await api("/me");
  $("studentName").textContent = data.profile.name || "Pelajar";
  $("studentMeta").textContent = data.profile.matric + " · " + data.profile.email;
  $("classTags").replaceChildren();
  (data.profile.classTabs || []).forEach(item => {
    const tag = document.createElement("span");
    tag.className = "tag";
    tag.textContent = item.classTab + " · " + item.type;
    $("classTags").appendChild(tag);
  });
  $("registerCard").hidden = true;
  $("receiptPanel").hidden = true;
  $("studentPanel").hidden = false;
  $("historyPanel").hidden = false;
  await loadSessions();
}

function formatTime(value) {
  return new Date(value).toLocaleTimeString("ms-MY", {
    timeZone: "Asia/Kuala_Lumpur", hour: "2-digit", minute: "2-digit"
  });
}

function formatDate(value) {
  return new Date(value + "T12:00:00+08:00").toLocaleDateString("ms-MY", {
    timeZone: "Asia/Kuala_Lumpur", weekday: "long", day: "numeric", month: "long"
  });
}

async function loadSessions() {
  const host = $("sessions");
  host.replaceChildren();
  try {
    const data = await api("/sessions");
    if (!data.sessions || !data.sessions.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "Tiada sesi kehadiran yang sedang dibuka untuk kelas anda.";
      host.appendChild(empty);
      return;
    }
    data.sessions.forEach(session => {
      const card = document.createElement("article");
      card.className = "session-card";
      const info = document.createElement("div");
      info.className = "session-info";
      const title = document.createElement("strong");
      title.textContent = session.classCode + " · " + session.sessionType;
      const detail = document.createElement("span");
      detail.textContent = formatDate(session.sessionDate) + " · " +
        formatTime(session.startsAt) + "–" + formatTime(session.endsAt) +
        (session.manual ? " · Kelas gantian" : "");
      info.append(title, detail);

      const actions = document.createElement("div");
      actions.className = "session-actions";
      const checkButton = document.createElement("button");
      checkButton.className = "btn primary";
      checkButton.type = "button";
      checkButton.textContent = "Check-in GPS";
      checkButton.addEventListener("click", () => checkIn(session.id, checkButton));
      const manualButton = document.createElement("button");
      manualButton.className = "btn light small";
      manualButton.type = "button";
      manualButton.textContent = "Mohon manual";
      manualButton.addEventListener("click", () => manualRequest(session.id, manualButton));
      actions.append(checkButton, manualButton);
      card.append(info, actions);
      host.appendChild(card);
    });
  } catch (error) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = error.message;
    host.appendChild(empty);
  }
}

function getLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("Pelayar ini tidak menyokong GPS."));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      position => resolve({
        lat: position.coords.latitude,
        lng: position.coords.longitude,
        accuracy: position.coords.accuracy
      }),
      error => reject(new Error(
        error.code === 1 ? "Akses lokasi tidak dibenarkan." :
        error.code === 2 ? "Lokasi tidak dapat dikesan." :
        "Masa mendapatkan lokasi telah tamat."
      )),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  });
}

async function checkIn(sessionId, button) {
  if (busy) return;
  busy = true;
  setBusy(button, true, "Mengesan lokasi...");
  try {
    const gps = await getLocation();
    button.textContent = "Merekodkan...";
    const data = await api("/attendance/check-in", {
      method: "POST",
      body: { sessionId, lat: gps.lat, lng: gps.lng, accuracy: gps.accuracy }
    });
    showReceipt(data);
  } catch (error) {
    if (error.code === "GEOFENCE_NOT_CONFIGURED") {
      message(error.message, "error");
    } else if (error.message.includes("Akses lokasi") ||
               error.message.includes("GPS") ||
               error.message.includes("Lokasi") ||
               error.message.includes("Masa mendapatkan")) {
      await submitManualRequest(sessionId);
    } else {
      alert(error.message);
    }
  } finally {
    busy = false;
    setBusy(button, false);
  }
}

async function manualRequest(sessionId, button) {
  if (busy) return;
  busy = true;
  setBusy(button, true, "Menghantar...");
  try {
    await submitManualRequest(sessionId);
  } finally {
    busy = false;
    setBusy(button, false);
  }
}

async function submitManualRequest(sessionId) {
  try {
    const data = await api("/attendance/manual-request", {
      method: "POST",
      body: { sessionId }
    });
    showReceipt(data);
  } catch (error) {
    alert(error.message);
  }
}

function showReceipt(data) {
  const pending = data.status === "PENDING_MANUAL";
  $("receiptTitle").textContent = pending ? "Permintaan dihantar" :
    data.status === "ALREADY_RECORDED" ? "Kehadiran telah direkodkan" : "Kehadiran direkodkan";
  $("receiptText").textContent = data.message || "";
  $("bkpStatus").textContent = pending ?
    "Menunggu semakan pensyarah. BKP belum dikemas kini." :
    (data.bkp && data.bkp.message) || "Kehadiran telah disimpan.";
  $("receiptInfo").replaceChildren();
  const attendance = data.attendance || {};
  const items = pending ? [
    ["Status", "Menunggu pengesahan"],
    ["Nombor rujukan", data.requestId || "—"]
  ] : [
    ["Status", attendance.status || data.status || "HADIR"],
    ["Nombor matrik", attendance.matric || $("studentMeta").textContent.split(" · ")[0]],
    ["Masa rekod", attendance.checked_in_at ? new Date(attendance.checked_in_at).toLocaleString("ms-MY") : "—"]
  ];
  items.forEach(([label, value]) => {
    const item = document.createElement("div");
    item.className = "receipt-item";
    const span = document.createElement("span");
    span.textContent = label;
    const strong = document.createElement("strong");
    strong.textContent = value;
    item.append(span, strong);
    $("receiptInfo").appendChild(item);
  });
  $("studentPanel").hidden = true;
  $("receiptPanel").hidden = false;
}

function signOut() {
  try { localStorage.removeItem(tokenKey); } catch {}
  try { sessionStorage.removeItem(tokenKey); } catch {}
  $("historyPanel").hidden = true;
  $("historyRecords").replaceChildren();
  token = "";
  challengeId = "";
  $("studentPanel").hidden = true;
  $("receiptPanel").hidden = true;
  $("registerCard").hidden = false;
  $("otpPanel").hidden = true;
  $("otp").value = "";
  message("Peranti ini telah log keluar.");
}

async function initialise() {
  await healthCheck();
  if (token) {
    try {
      await loadStudent();
    } catch (error) {
      if (error.status === 401) signOut();
      message(error.message, "error");
    }
  }
}

$("requestOtpForm").addEventListener("submit", requestOtp);
$("verifyOtpButton").addEventListener("click", verifyOtp);
$("signOutButton").addEventListener("click", async () => {
  const button = $("signOutButton");
  setBusy(button, true);
  try {
    await api("/auth/revoke-device", { method: "POST" });
    signOut();
  } catch (error) {
    if (error.status === 401) signOut();
    else {
      const feedback = $("historyRecords");
      feedback.textContent = error.message;
    }
  } finally {
    setBusy(button, false);
  }
});
$("historyButton").addEventListener("click", async () => {
  const list = $("historyRecords");
  try {
    const { records } = await api("/attendance/history");
    list.replaceChildren(...records.map(row => {
      const item = document.createElement("li");
      item.textContent = [row.session_date, row.class_code, row.session_type, row.status, row.bkp_sync_status]
        .filter(Boolean).join(" · ");
      return item;
    }));
    if (!records.length) list.textContent = "Tiada rekod.";
  } catch (error) {
    list.textContent = error.message;
  }
});
$("refreshButton").addEventListener("click", loadSessions);
$("backButton").addEventListener("click", () => {
  $("receiptPanel").hidden = true;
  $("studentPanel").hidden = false;
  $("historyPanel").hidden = false;
  loadSessions();
});

initialise();
