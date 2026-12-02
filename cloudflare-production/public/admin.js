const API = "/api/v1";
const $ = id => document.getElementById(id);
let classOptions = [];
let analyticsType = "LECTURE";
let lectureView = "OVERALL";
let reportOffset = 0;

async function api(path, options = {}) {
  const response = await fetch(API + path, {
    method: options.method || "GET",
    headers: { "content-type": "application/json" },
    body: options.body ? JSON.stringify(options.body) : undefined,
    cache: "no-store",
    credentials: "same-origin"
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    throw new Error(data.message || "Permintaan gagal (HTTP " + response.status + ").");
  }
  return data;
}

function fmt(value) {
  if (!value) return "—";
  return new Date(value).toLocaleString("ms-MY", {
    timeZone: "Asia/Kuala_Lumpur",
    dateStyle: "medium",
    timeStyle: "short"
  });
}
function fmtDate(value) {
  if (!value) return "—";
  return new Date(value + "T12:00:00+08:00").toLocaleDateString("ms-MY", {
    timeZone: "Asia/Kuala_Lumpur",
    day: "numeric",
    month: "short",
    year: "numeric"
  });
}
function malaysiaToday() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kuala_Lumpur",
    year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}
function showMessage(id, text, type) {
  const node = $(id);
  if (!node) return;
  node.textContent = text || "";
  node.className = "admin-message" + (type ? " " + type : "");
}
function addOption(select, value, label) {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  select.appendChild(option);
}
function setCell(row, value, strong = false) {
  const cell = row.insertCell();
  if (strong) {
    const node = document.createElement("strong");
    node.textContent = value == null ? "—" : String(value);
    cell.appendChild(node);
  } else {
    cell.textContent = value == null || value === "" ? "—" : String(value);
  }
  return cell;
}
function statusPill(status) {
  const labels = {
    PRESENT: ["Hadir", "present"],
    PENDING: ["Semakan manual", "pending"],
    ABSENT: ["Tidak hadir", "absent"],
    NOT_RECORDED: ["Belum direkodkan", "not-recorded"],
    NOT_STARTED: ["Belum bermula", "not-started"]
  };
  const item = labels[status] || [status || "—", "not-recorded"];
  const pill = document.createElement("span");
  pill.className = "status-pill " + item[1];
  pill.textContent = item[0];
  return pill;
}
function syncPill(status) {
  const value = String(status || "").toUpperCase();
  const pill = document.createElement("span");
  let cls = "not-recorded";
  let label = value || "Belum diproses";
  if (["SYNCED_AUTO", "SYNCED"].includes(value)) { cls = "synced"; label = "Disegerakkan"; }
  else if (["PENDING", "PENDING_AUTO_SYNC", "RETRY", "PROCESSING", "DRY_RUN"].includes(value)) { cls = "sync-pending"; label = value === "DRY_RUN" ? "Ujian sahaja" : "Menunggu"; }
  else if (["SYNC_ERROR", "CONFLICT", "REVIEW", "DEAD"].includes(value)) { cls = "sync-error"; label = value === "CONFLICT" ? "Konflik BKP" : "Perlu semakan"; }
  pill.className = "status-pill " + cls;
  pill.textContent = label;
  return pill;
}

async function loadClasses() {
  const data = await api("/admin/classes");
  classOptions = data.classes || [];
  const select = $("classSelect");
  const current = select.value;
  select.replaceChildren();
  const grouped = new Map();
  classOptions.forEach(item => {
    if (!grouped.has(item.classCode)) grouped.set(item.classCode, []);
    grouped.get(item.classCode).push(item.sessionType);
  });
  for (const [code, types] of grouped) {
    addOption(select, code, code + " · " + [...new Set(types)].map(sessionTypeName).join(" / "));
  }
  if (current && grouped.has(current)) select.value = current;
  if (!select.value && select.options.length) select.selectedIndex = 0;
  updateTypesForClass();
  populateAnalyticsClasses();
  await loadReplacementDates();
}
function sessionTypeName(type) {
  return type === "LECTURE" ? "Kuliah" : type === "TUTORIAL" ? "Tutorial" : "Amali";
}
function updateTypesForClass() {
  const classCode = $("classSelect").value;
  const types = [...new Set(classOptions.filter(item => item.classCode === classCode).map(item => item.sessionType))];
  const select = $("typeSelect");
  const current = select.value;
  select.replaceChildren();
  types.forEach(type => addOption(select, type, sessionTypeName(type)));
  if (types.includes(current)) select.value = current;
  else if (select.options.length) select.selectedIndex = 0;
}
async function loadReplacementDates() {
  const select = $("replacementDate");
  select.replaceChildren();
  addOption(select, "", "Memuatkan tarikh BKP...");
  const classCode = $("classSelect").value;
  const type = $("typeSelect").value;
  if (!classCode || !type) return;
  try {
    const data = await api("/admin/replacement-dates?classCode=" + encodeURIComponent(classCode) + "&type=" + encodeURIComponent(type));
    const dates = (data.options && data.options.dates) || [];
    select.replaceChildren();
    const first = document.createElement("option");
    first.value = "";
    first.disabled = true;
    first.selected = true;
    first.textContent = dates.length ? "Pilih satu atau lebih tarikh BKP asal" : "Tiada tarikh BKP tersedia";
    select.appendChild(first);
    dates.forEach(date => addOption(select, date, date));
  } catch (error) {
    select.replaceChildren();
    addOption(select, "", "Tarikh BKP tidak dapat dimuatkan");
    showMessage("openSessionMessage", error.message, "error");
  }
}

function populateAnalyticsClasses() {
  const select = $("analyticsClassSelect");
  const current = select.value;
  const options = classOptions.filter(item => item.sessionType === analyticsType);
  const unique = [...new Map(options.map(item => [item.classCode, item])).values()];
  select.replaceChildren();
  unique.forEach(item => addOption(select, item.classCode, item.classCode));
  if (current && unique.some(item => item.classCode === current)) select.value = current;
  else if (select.options.length) select.selectedIndex = 0;
}
function syncAnalyticsControls() {
  document.querySelectorAll("[data-attendance-type]").forEach(button => {
    button.classList.toggle("active", button.dataset.attendanceType === analyticsType);
  });
  document.querySelectorAll("[data-lecture-view]").forEach(button => {
    button.classList.toggle("active", button.dataset.lectureView === lectureView);
  });
  $("lectureViewGroup").hidden = analyticsType !== "LECTURE";
  const needsClass = analyticsType !== "LECTURE" || lectureView === "CLASS";
  $("analyticsClassWrap").hidden = !needsClass;
  populateAnalyticsClasses();
}
function setAnalyticsType(type) {
  analyticsType = type;
  lectureView = type === "LECTURE" ? "OVERALL" : "CLASS";
  syncAnalyticsControls();
  loadAttendanceSummary();
}
function setLectureView(view) {
  lectureView = view;
  syncAnalyticsControls();
  loadAttendanceSummary();
}
function renderSummary(data) {
  const totals = data.totals || {};
  const classes = data.classes || [];
  const total = Number(totals.total || 0);
  const present = Number(totals.present || 0);
  const pending = Number(totals.pending || 0);
  const absent = Number(totals.absent || 0);
  const notRecorded = Number(totals.notRecorded || 0);
  const rate = Number(totals.attendanceRate || 0);
  $("aTotal").textContent = total;
  $("aPresent").textContent = present;
  $("aPending").textContent = pending;
  $("aNotRecorded").textContent = absent + notRecorded;
  $("aRate").textContent = rate.toFixed(rate % 1 ? 1 : 0) + "%";
  $("aNotRecordedLabel").textContent = notRecorded && absent ? "Belum hadir / tidak hadir" : notRecorded ? "Belum direkodkan" : "Tidak hadir";
  $("aNotRecordedHint").textContent = notRecorded
    ? absent + " tidak hadir · " + notRecorded + " belum direkodkan"
    : "Sesi telah tamat";
  $("rateText").textContent = present + " / " + total + " pelajar";
  $("rateBar").style.width = Math.max(0, Math.min(100, rate)) + "%";
  $("attendanceDateLabel").textContent = fmtDate(data.date);
  $("attendanceTitle").textContent = sessionTypeName(analyticsType) + (analyticsType === "LECTURE" && lectureView === "OVERALL"
    ? " · Keseluruhan" : " · " + ($("analyticsClassSelect").value || "Kelas"));
  $("attendanceSubtitle").textContent = analyticsType === "LECTURE" && lectureView === "OVERALL"
    ? "Gabungan pelajar kuliah daripada semua kumpulan tutorial yang mempunyai sesi pada tarikh dipilih."
    : "Senarai pelajar dan status kehadiran bagi kelas yang dipilih.";
  const breakdown = $("attendanceClassBreakdown");
  const rosterPanel = $("attendanceRoster");
  const overallLecture = analyticsType === "LECTURE" && lectureView === "OVERALL";
  breakdown.hidden = !overallLecture;
  rosterPanel.hidden = overallLecture;
  if (overallLecture) renderClassBreakdown(classes);
  else renderStudentRoster(classes[0] || null);
  let message = data.message || "";
  if (classes.length && notRecorded) {
    message = notRecorded + " pelajar belum direkodkan; angka ini tidak dianggap tidak hadir sehingga sesi tamat.";
  } else if (classes.length && absent) {
    message = absent + " pelajar dikira tidak hadir selepas sesi tamat.";
  } else if (classes.length) {
    message = "Data kehadiran dipaparkan berdasarkan enrolmen aktif dan rekod sesi bagi tarikh ini.";
  }
  showMessage("attendanceMessage", message, classes.length ? "" : "error");
}
function renderClassBreakdown(classes) {
  const table = $("classBreakdownTable");
  const body = table.tBodies[0] || table.createTBody();
  body.replaceChildren();
  $("classCountLabel").textContent = classes.length + " kelas";
  if (!classes.length) {
    const row = body.insertRow();
    const cell = row.insertCell();
    cell.colSpan = 7;
    cell.className = "empty-cell";
    cell.textContent = "Tiada sesi kuliah dijadualkan pada tarikh ini.";
    return;
  }
  classes.forEach(item => {
    const row = body.insertRow();
    setCell(row, item.classCode, true);
    setCell(row, item.total);
    setCell(row, item.present);
    setCell(row, item.pending);
    setCell(row, Number(item.absent || 0) + Number(item.notRecorded || 0));
    setCell(row, Number(item.attendanceRate || 0).toFixed(item.attendanceRate % 1 ? 1 : 0) + "%");
    const actionCell = row.insertCell();
    const button = document.createElement("button");
    button.type = "button";
    button.className = "class-open-button";
    button.textContent = "Lihat kelas";
    button.addEventListener("click", () => {
      lectureView = "CLASS";
      syncAnalyticsControls();
      $("analyticsClassSelect").value = item.classCode;
      loadAttendanceSummary();
    });
    actionCell.appendChild(button);
  });
}
function renderStudentRoster(group) {
  const table = $("studentRosterTable");
  const body = table.tBodies[0] || table.createTBody();
  body.replaceChildren();
  const students = group && group.students ? group.students : [];
  $("rosterTitle").textContent = group ? "Senarai pelajar · " + group.classCode : "Senarai pelajar";
  $("rosterCountLabel").textContent = students.length + " pelajar";
  if (!group) {
    const row = body.insertRow();
    const cell = row.insertCell();
    cell.colSpan = 5;
    cell.className = "empty-cell";
    cell.textContent = "Tiada sesi atau roster untuk kelas dan tarikh yang dipilih.";
    return;
  }
  if (!students.length) {
    const row = body.insertRow();
    const cell = row.insertCell();
    cell.colSpan = 5;
    cell.className = "empty-cell";
    cell.textContent = "Tiada pelajar aktif dalam enrolmen kelas ini.";
    return;
  }
  students.forEach(student => {
    const row = body.insertRow();
    setCell(row, student.fullName, true);
    setCell(row, student.matric);
    const statusCell = row.insertCell();
    statusCell.appendChild(statusPill(student.status));
    setCell(row, student.checkedInAt ? fmt(student.checkedInAt) : "—");
    const bkpCell = row.insertCell();
    bkpCell.appendChild(syncPill(student.bkpSyncStatus));
  });
}

async function loadAttendanceSummary() {
  const date = $("attendanceDate").value || malaysiaToday();
  const needsClass = analyticsType !== "LECTURE" || lectureView === "CLASS";
  const classCode = needsClass ? $("analyticsClassSelect").value : "";
  if (needsClass && !classCode) {
    renderSummary({ date, totals: {}, classes: [], message: "Tiada kelas aktif untuk jenis sesi ini." });
    return;
  }
  const params = new URLSearchParams({ type: analyticsType, date });
  if (classCode) params.set("classCode", classCode);
  $("attendanceMessage").textContent = "Memuatkan analitik kehadiran...";
  try {
    const data = await api("/admin/attendance-summary?" + params.toString());
    renderSummary(data);
  } catch (error) {
    showMessage("attendanceMessage", error.message, "error");
    $("attendanceClassBreakdown").hidden = true;
    $("attendanceRoster").hidden = true;
  }
}

async function loadOverview() {
  const data = await api("/admin/overview");
  const counts = data.counts || {};
  $("mStudents").textContent = counts.students ?? 0;
  $("mEnrolments").textContent = counts.enrolments ?? 0;
  $("mAttendance").textContent = counts.attendance ?? 0;
  $("mManual").textContent = counts.pendingManual ?? 0;
  $("mBkp").textContent = counts.pendingBkp ?? 0;
}
async function loadOpenSessions() {
  const host = $("openSessions");
  host.replaceChildren();
  const data = await api("/admin/sessions/open");
  const sessions = data.sessions || [];
  if (!sessions.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "Tiada sesi gantian sedang dibuka.";
    host.appendChild(empty);
    return;
  }
  sessions.forEach(session => {
    const item = document.createElement("article");
    item.className = "admin-item";
    const main = document.createElement("div");
    main.className = "admin-item-main";
    const title = document.createElement("strong");
    title.textContent = session.class_code + " · " + sessionTypeName(session.session_type);
    const detail = document.createElement("p");
    detail.textContent = session.session_date + " · " + fmt(session.starts_at) + " hingga " + fmt(session.ends_at) + " · BKP: " + (session.notes || "—");
    main.append(title, detail);
    const actions = document.createElement("div");
    actions.className = "admin-actions";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "btn danger small";
    close.textContent = "Tutup sesi";
    close.addEventListener("click", async () => {
      if (!confirm("Tutup sesi gantian " + session.class_code + "?")) return;
      close.disabled = true;
      try {
        await api("/admin/sessions/close", { method: "POST", body: { sessionId: session.id } });
        await refreshAll();
      } catch (error) {
        alert(error.message);
        close.disabled = false;
      }
    });
    actions.appendChild(close);
    item.append(main, actions);
    host.appendChild(item);
  });
}
async function loadReviews() {
  const host = $("pendingReviews");
  host.replaceChildren();
  const data = await api("/admin/manual-review/pending");
  const requests = data.requests || [];
  $("reviewNavCount").textContent = requests.length;
  $("reviewNavCount").hidden = requests.length === 0;
  if (!requests.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "Tiada permintaan semakan manual.";
    host.appendChild(empty);
    return;
  }
  requests.forEach(request => {
    const item = document.createElement("article");
    item.className = "admin-item";
    const main = document.createElement("div");
    main.className = "admin-item-main";
    const title = document.createElement("strong");
    title.textContent = request.full_name + " · " + request.matric;
    const detail = document.createElement("p");
    detail.textContent = request.class_code + " · " + sessionTypeName(request.session_type) + " · " + request.session_date + " · " + fmt(request.requested_at) +
      "\\nSebab: " + (request.reason || "—") + " · GPS: " + (request.gps_status || "—") +
      " · Ketepatan: " + (request.gps_accuracy_m ?? "—") + " m · Jarak: " + (request.gps_distance_m ?? "—") + " m";
    main.append(title, detail);
    const actions = document.createElement("div");
    actions.className = "admin-actions";
    const approve = document.createElement("button");
    approve.type = "button";
    approve.className = "btn primary small";
    approve.textContent = "Luluskan";
    const reject = document.createElement("button");
    reject.type = "button";
    reject.className = "btn danger small";
    reject.textContent = "Tolak";
    async function decide(decision) {
      approve.disabled = true;
      reject.disabled = true;
      const note = decision === "REJECTED" ? (prompt("Catatan penolakan (pilihan):") || "") : "Diluluskan oleh pensyarah.";
      try {
        await api("/admin/manual-review/decision", { method: "POST", body: { requestId: request.request_id, decision, note } });
        await refreshAll();
      } catch (error) {
        alert(error.message);
        approve.disabled = false;
        reject.disabled = false;
      }
    }
    approve.addEventListener("click", () => decide("APPROVED"));
    reject.addEventListener("click", () => decide("REJECTED"));
    actions.append(approve, reject);
    item.append(main, actions);
    host.appendChild(item);
  });
}

async function openManualSession() {
  const classCode = $("classSelect").value;
  const sessionType = $("typeSelect").value;
  const durationMinutes = Number($("duration").value);
  const replacementForDates = Array.from($("replacementDate").selectedOptions)
    .map(option => option.value).filter(Boolean);
  if (!classCode) { showMessage("openSessionMessage", "Tiada kelas aktif dalam roster.", "error"); return; }
  if (!replacementForDates.length) { showMessage("openSessionMessage", "Pilih sekurang-kurangnya satu tarikh BKP asal.", "error"); return; }
  if (replacementForDates.length > 12) { showMessage("openSessionMessage", "Maksimum 12 tarikh BKP boleh dipilih.", "error"); return; }
  const button = $("openSessionButton");
  button.disabled = true;
  button.textContent = "Membuka sesi...";
  try {
    const result = await api("/admin/sessions/manual", {
      method: "POST",
      body: { classCode, sessionType, durationMinutes, replacementForDates, notes: $("sessionNotes").value.trim() }
    });
    showMessage("openSessionMessage", result.message + " ID: " + result.sessionId, "success");
    $("sessionNotes").value = "";
    Array.from($("replacementDate").options).forEach(option => { option.selected = false; });
    if ($("replacementDate").options.length) $("replacementDate").options[0].selected = true;
    await refreshAll();
  } catch (error) {
    showMessage("openSessionMessage", error.message, "error");
  } finally {
    button.disabled = false;
    button.textContent = "Buka sesi sekarang";
  }
}

async function loadReport(offset = 0) {
  const report = $("reportType").value;
  const date = $("reportDate").value;
  const params = new URLSearchParams({ report, date, offset });
  const table = $("reportTable");
  try {
    const data = await api("/admin/report?" + params.toString());
    const records = data.records || [];
    if (report !== $("reportType").value || date !== $("reportDate").value) return;
    table.replaceChildren();
    if (records.length) {
      const keys = Object.keys(records[0]);
      const header = table.createTHead().insertRow();
      keys.forEach(key => {
        const cell = document.createElement("th");
        cell.scope = "col";
        cell.textContent = key.replaceAll("_", " ");
        header.appendChild(cell);
      });
      const body = table.createTBody();
      records.forEach(record => {
        const row = body.insertRow();
        keys.forEach(key => setCell(row, record[key]));
      });
    } else {
      const body = table.createTBody();
      const row = body.insertRow();
      const cell = row.insertCell();
      cell.colSpan = 1;
      cell.className = "empty-cell";
      cell.textContent = "Tiada rekod untuk penapis ini.";
    }
    reportOffset = offset;
    $("reportPrev").disabled = offset === 0;
    $("reportNext").disabled = records.length < 100;
    $("reportMessage").textContent = records.length
      ? "Rekod " + (offset + 1) + "–" + (offset + records.length)
      : "Tiada rekod.";
  } catch (error) {
    $("reportMessage").textContent = error.message;
  }
}
async function refreshAll() {
  $("adminStatus").textContent = "Sedang mengemas kini...";
  try {
    await Promise.all([loadOverview(), loadClasses(), loadOpenSessions(), loadReviews()]);
    await Promise.all([loadAttendanceSummary(), loadReport()]);
    $("adminDot").className = "dot good";
    $("overviewDot").className = "dot good";
    $("adminStatus").textContent = "Akses disahkan";
    $("overviewStatus").textContent = "Sistem dalam talian · Data berjaya dimuatkan";
    $("lastUpdated").textContent = "Dikemas kini " + new Date().toLocaleTimeString("ms-MY", { timeZone: "Asia/Kuala_Lumpur", hour: "2-digit", minute: "2-digit" });
  } catch (error) {
    $("adminDot").className = "dot bad";
    $("overviewDot").className = "dot bad";
    $("adminStatus").textContent = "Semakan gagal";
    $("overviewStatus").textContent = error.message;
  }
}

$("refreshAdmin").addEventListener("click", refreshAll);
$("classSelect").addEventListener("change", () => { updateTypesForClass(); loadReplacementDates(); });
$("typeSelect").addEventListener("change", loadReplacementDates);
$("attendanceDate").value = malaysiaToday();
$("attendanceDate").addEventListener("change", loadAttendanceSummary);
$("analyticsClassSelect").addEventListener("change", loadAttendanceSummary);
document.querySelectorAll("[data-attendance-type]").forEach(button => {
  button.addEventListener("click", () => setAnalyticsType(button.dataset.attendanceType));
});
document.querySelectorAll("[data-lecture-view]").forEach(button => {
  button.addEventListener("click", () => setLectureView(button.dataset.lectureView));
});
document.querySelectorAll("[data-nav]").forEach(link => {
  link.addEventListener("click", () => {
    document.querySelectorAll("[data-nav]").forEach(item => item.classList.toggle("active", item === link));
  });
});
$("openSessionButton").addEventListener("click", openManualSession);
$("reportLoad").addEventListener("click", () => loadReport());
$("reportType").addEventListener("change", () => loadReport());
$("reportDate").addEventListener("change", () => loadReport());
$("reportPrev").addEventListener("click", () => loadReport(Math.max(0, reportOffset - 100)));
$("reportNext").addEventListener("click", () => loadReport(reportOffset + 100));
$("overrideForm").addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    const result = await api("/admin/attendance/mark-present", {
      method: "POST",
      body: {
        sessionId: $("overrideSession").value.trim(),
        matric: $("overrideMatric").value.trim(),
        note: $("overrideNote").value.trim()
      }
    });
    $("overrideMessage").textContent = result.status === "RECORDED"
      ? "Kehadiran berjaya direkodkan."
      : "Kehadiran telah direkodkan sebelum ini.";
    await Promise.all([loadReport(), refreshAll()]);
  } catch (error) {
    $("overrideMessage").textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

refreshAll();
setInterval(() => {
  if (document.hidden) return;
  if ($("reportType").value === "alerts" && reportOffset === 0) loadReport();
  if ($("attendance").getBoundingClientRect().top < window.innerHeight && $("attendance").getBoundingClientRect().bottom > 0) loadAttendanceSummary();
}, 60000);
