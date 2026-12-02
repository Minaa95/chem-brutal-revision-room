import { malaysiaDate, malaysiaWeekday, getAppConfig, isTeachingDateAllowed, localDateTimeIso, addMinutes, scheduledSession } from "../../../lib/schedule.js";

const MATRIC_RE = /^M[SK]\d{6,}$/i;

function json(data, status, requestId) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "pragma": "no-cache",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-request-id": requestId || crypto.randomUUID()
    }
  });
}

function fail(message, status, requestId, code) {
  return json({ ok: false, error: code || "REQUEST_FAILED", message: message }, status, requestId);
}

async function readJson(request, limit = 30000) {
  const raw = await request.text();
  if (raw.length > limit) throw new Error("BODY_TOO_LARGE");
  return raw ? JSON.parse(raw) : {};
}

function requiredSecret(env, key) {
  const value = String(env[key] || "");
  if (!value || value.length < 24) throw new Error("SERVER_CONFIGURATION_MISSING");
  return value;
}

function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a || ""));
  const y = new TextEncoder().encode(String(b || ""));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function digest(value) {
  const bytes = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash)).map(v => v.toString(16).padStart(2, "0")).join("");
}

async function digestBase64(value) {
  const bytes = new TextEncoder().encode(value);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let binary = "";
  for (const byte of hash) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function randomHex(bytes) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return Array.from(data).map(v => v.toString(16).padStart(2, "0")).join("");
}

function haversine(lat1, lng1, lat2, lng2) {
  const rad = n => n * Math.PI / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function maskedEmail(email) {
  const parts = String(email).split("@");
  if (parts.length !== 2) return "***";
  return parts[0].slice(0, 1) + "***@" + parts[1];
}

async function callGasDispatch(env, functionName, args) {
  const gasUrl = String(env.GAS_WEBAPP_URL || "").trim();
  const secret = requiredSecret(env, "GAS_BRIDGE_SECRET");
  if (!gasUrl) throw new Error("GAS_BRIDGE_NOT_CONFIGURED");
  const requestId = crypto.randomUUID().replace(/-/g, "");
  const callback = "sakmsOtpCb" + requestId.slice(0, 10);
  const signal = AbortSignal.timeout(15000);
  const post = await fetch(gasUrl, {
    signal,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId, functionName, args: [...args, secret] }),
    redirect: "follow"
  });
  if (!post.ok) throw new Error("APPS_SCRIPT_POST_HTTP_" + post.status);
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 400));
    const statusUrl = new URL(gasUrl);
    statusUrl.searchParams.set("api", "status");
    statusUrl.searchParams.set("requestId", requestId);
    statusUrl.searchParams.set("prefix", callback);
    const response = await fetch(statusUrl.toString(), { redirect: "follow", signal });
    if (!response.ok) continue;
    const raw = await response.text();
    const prefix = callback + "(";
    const pos = raw.indexOf(prefix);
    const close = raw.lastIndexOf(");");
    if (pos < 0 || close <= pos) continue;
    let status;
    try { status = JSON.parse(raw.slice(pos + prefix.length, close)); } catch (_) { continue; }
    if (!status || status.ready !== true) continue;
    if (status.ok !== true) throw new Error(String(status.error || "APPS_SCRIPT_BRIDGE_FAILED"));
    return status.result || {};
  }
  throw new Error("APPS_SCRIPT_BRIDGE_TIMEOUT");
}

async function sendOtpEmail(env, email, name, otp) {
  const result = await callGasDispatch(env, "cloudflareSendOtpV1", [email, name || "pelajar", otp]);
  if (!result || result.ok !== true) throw new Error("OTP_DELIVERY_FAILED");
}
async function requestOtp(request, env, db, requestId) {
  const body = await readJson(request);
  const matric = String(body.matric || "").trim().toUpperCase();
  const email = String(body.email || "").trim().toLowerCase();
  if (!MATRIC_RE.test(matric)) return fail("Masukkan nombor matrik MS atau MK yang sah.", 400, requestId, "INVALID_MATRIC");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return fail("Masukkan alamat e-mel yang sah.", 400, requestId, "INVALID_EMAIL");

  const student = await db.prepare(
    "SELECT matric, full_name, email, active FROM students WHERE matric = ?"
  ).bind(matric).first();
  if (!student || Number(student.active) !== 1) {
    return fail("Nombor matrik tidak ditemui dalam senarai pelajar aktif. Sila semak semula.", 404, requestId, "STUDENT_NOT_FOUND");
  }
  const boundEmail = String(student.email || "").trim().toLowerCase();
  if (boundEmail && boundEmail !== email) {
    return fail("Nombor matrik ini telah dipautkan kepada e-mel lain. Sila hubungi pensyarah untuk bantuan.", 409, requestId, "EMAIL_ALREADY_BOUND");
  }
  const emailOwner = await db.prepare(
    "SELECT matric FROM students WHERE email = ? COLLATE NOCASE AND matric <> ? LIMIT 1"
  ).bind(email, matric).first();
  if (emailOwner) return fail("E-mel ini telah dipautkan kepada nombor matrik lain.", 409, requestId, "EMAIL_IN_USE");

  const now = new Date();
  const nowIso = now.toISOString();
  const cutoff = new Date(now.getTime() - 15 * 60000).toISOString();
  const otp = randomHex(4).toUpperCase();
  const salt = randomHex(16);
  const pepper = requiredSecret(env, "OTP_PEPPER");
  const otpHash = await digest(salt + "|" + otp + "|" + pepper);
  const challengeId = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + 10 * 60000).toISOString();
  const ip = request.headers.get("cf-connecting-ip") || "";
  const ipHash = ip ? await digest(ip + "|" + requiredSecret(env, "RATE_LIMIT_PEPPER")) : null;

  const cooldown = addMinutes(nowIso, -1);
  const reserved = await db.prepare(
    "INSERT INTO otp_challenges (id, matric, email, otp_hash, salt, status, attempts, ip_hash, created_at, expires_at) " +
    "SELECT ?, ?, ?, ?, ?, 'SENDING', 0, ?, ?, ? FROM (SELECT COUNT(*) AS total, MAX(created_at) AS latest FROM otp_challenges " +
    "WHERE matric = ? AND created_at >= ?) " +
    "WHERE total < 3 AND COALESCE(latest, '') <= ?"
  ).bind(challengeId, matric, email, otpHash, salt, ipHash, nowIso, expiresAt, matric, cutoff, cooldown).run();
  if (!reserved.meta.changes) {
    return fail("Had permintaan kod dicapai. Tunggu sebelum meminta kod baharu.", 429, requestId, "OTP_RATE_LIMITED");
  }

  try {
    await sendOtpEmail(env, email, student.full_name, otp);
  } catch (error) {
    await db.prepare("UPDATE otp_challenges SET status = 'SEND_FAILED' WHERE id = ? AND status = 'SENDING'")
      .bind(challengeId).run();
    console.error("OTP delivery failed", requestId, error && error.message ? error.message : "delivery error");
    return fail("E-mel pengesahan tidak dapat dihantar. Sila cuba semula sebentar lagi.", 502, requestId, "OTP_DELIVERY_FAILED");
  }

  await db.batch([
    db.prepare("UPDATE otp_challenges SET status = 'PENDING' WHERE id = ? AND status = 'SENDING'").bind(challengeId),
    db.prepare(
      "UPDATE otp_challenges SET status = 'SUPERSEDED' WHERE matric = ? AND email = ? COLLATE NOCASE " +
      "AND id <> ? AND status = 'PENDING'"
    ).bind(matric, email, challengeId)
  ]);

  return json({
    ok: true,
    challengeId: challengeId,
    maskedEmail: maskedEmail(email),
    expiresInMinutes: 10,
    message: "Kod pengesahan telah dihantar. Semak inbox atau folder spam e-mel anda."
  }, 200, requestId);
}

async function verifyOtp(request, env, db, requestId) {
  const body = await readJson(request);
  const matric = String(body.matric || "").trim().toUpperCase();
  const email = String(body.email || "").trim().toLowerCase();
  const otp = String(body.otp || "").trim().toUpperCase();
  const requestedChallenge = String(body.challengeId || "");
  const userAgent = String(request.headers.get("user-agent") || "").slice(0, 250);
  if (!MATRIC_RE.test(matric) || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || !/^[A-F0-9]{8}$/.test(otp)) {
    return fail("Maklumat pendaftaran atau kod pengesahan tidak sah.", 400, requestId, "INVALID_OTP_INPUT");
  }

  const challenge = await db.prepare(
    "SELECT id, otp_hash, salt, attempts, status, expires_at FROM otp_challenges " +
    "WHERE matric = ? AND email = ? COLLATE NOCASE AND status = 'PENDING' AND (? = '' OR id = ?) " +
    "ORDER BY created_at DESC LIMIT 1"
  ).bind(matric, email, requestedChallenge, requestedChallenge).first();
  if (!challenge) return fail("Kod tidak ditemui atau telah digunakan. Minta kod pengesahan baharu.", 404, requestId, "OTP_NOT_FOUND");
  if (Date.parse(challenge.expires_at) <= Date.now()) {
    await db.prepare("UPDATE otp_challenges SET status = 'EXPIRED' WHERE id = ? AND status = 'PENDING'")
      .bind(challenge.id).run();
    return fail("Kod pengesahan telah tamat tempoh. Sila minta kod baharu.", 410, requestId, "OTP_EXPIRED");
  }
  if (Number(challenge.attempts || 0) >= 5) {
    await db.prepare("UPDATE otp_challenges SET status = 'LOCKED' WHERE id = ? AND status = 'PENDING'")
      .bind(challenge.id).run();
    return fail("Terlalu banyak percubaan. Sila minta kod pengesahan baharu.", 423, requestId, "OTP_LOCKED");
  }

  const pepper = requiredSecret(env, "OTP_PEPPER");
  const suppliedHash = await digest(challenge.salt + "|" + otp + "|" + pepper);
  if (!safeEqual(suppliedHash, challenge.otp_hash)) {
    await db.prepare(
      "UPDATE otp_challenges SET attempts = attempts + 1, " +
      "status = CASE WHEN attempts + 1 >= 5 THEN 'LOCKED' ELSE 'PENDING' END " +
      "WHERE id = ? AND status = 'PENDING' AND attempts < 5"
    ).bind(challenge.id).run();
    return fail("Kod pengesahan tidak tepat. Sila cuba semula.", 400, requestId, "OTP_INCORRECT");
  }

  const student = await db.prepare("SELECT matric, full_name, email, active FROM students WHERE matric = ?")
    .bind(matric).first();
  if (!student || Number(student.active) !== 1) return fail("Rekod pelajar tidak aktif atau tidak dijumpai.", 404, requestId, "STUDENT_NOT_FOUND");
  if (student.email && String(student.email).toLowerCase() !== email) {
    return fail("Nombor matrik ini telah dipautkan kepada e-mel lain. Sila hubungi pensyarah.", 409, requestId, "EMAIL_ALREADY_BOUND");
  }
  const emailOwner = await db.prepare(
    "SELECT matric FROM students WHERE email = ? COLLATE NOCASE AND matric <> ? LIMIT 1"
  ).bind(email, matric).first();
  if (emailOwner) return fail("E-mel ini telah digunakan untuk nombor matrik lain.", 409, requestId, "EMAIL_IN_USE");

  const token = randomHex(32);
  const tokenHash = await digest(token + "|" + requiredSecret(env, "TOKEN_PEPPER"));
  const verifiedAt = new Date().toISOString();
  const redemptionId = crypto.randomUUID();
  const results = await db.batch([
    db.prepare(
      "UPDATE otp_challenges SET status = 'USED', verified_at = ?, redemption_id = ? " +
      "WHERE id = ? AND status = 'PENDING' AND expires_at > ? AND attempts < 5 AND otp_hash = ? " +
      "AND EXISTS (SELECT 1 FROM students WHERE matric = ? AND active = 1 AND (email IS NULL OR email = '' OR email = ?)) " +
      "AND NOT EXISTS (SELECT 1 FROM students WHERE email = ? AND matric <> ?)"
    ).bind(verifiedAt, redemptionId, challenge.id, verifiedAt, suppliedHash, matric, email, email, matric),
    db.prepare(
      "UPDATE students SET email = ?, claimed_at = COALESCE(claimed_at, ?), updated_at = ? " +
      "WHERE matric = ? AND active = 1 AND EXISTS (SELECT 1 FROM otp_challenges WHERE id = ? AND redemption_id = ?)"
    ).bind(email, verifiedAt, verifiedAt, matric, challenge.id, redemptionId),
    db.prepare(
      "INSERT INTO devices (token_hash, matric, email, user_agent, created_at, last_seen_at) " +
      "SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (" +
      "SELECT 1 FROM otp_challenges WHERE id = ? AND status = 'USED' AND redemption_id = ?)"
    ).bind(tokenHash, matric, email, userAgent, verifiedAt, verifiedAt, challenge.id, redemptionId)
  ]);
  const challengeUsed = Number(results[0] && results[0].meta && results[0].meta.changes || 0);
  const deviceCreated = Number(results[2] && results[2].meta && results[2].meta.changes || 0);
  if (challengeUsed !== 1 || deviceCreated !== 1) {
    return fail("Kod ini telah digunakan atau tidak lagi sah. Minta kod baharu.", 409, requestId, "OTP_ALREADY_USED");
  }

  const enrolments = await db.prepare(
    "SELECT class_code AS classTab, session_type AS type FROM enrolments " +
    "WHERE matric = ? AND active = 1 ORDER BY class_code, session_type"
  ).bind(matric).all();

  await db.prepare(
    "INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json, created_at) " +
    "VALUES (?, ?, 'STUDENT_DEVICE_REGISTERED', 'STUDENT', ?, ?, ?)"
  ).bind(crypto.randomUUID(), email, matric, JSON.stringify({ userAgent: userAgent }), verifiedAt).run();

  return json({
    ok: true,
    deviceToken: token,
    profile: { matric: matric, name: student.full_name, email: email, classTabs: enrolments.results || [] },
    message: "Pendaftaran berjaya. Peranti ini akan diingati untuk daftar masuk seterusnya."
  }, 200, requestId);
}

async function requireDevice(request, env, db) {
  const header = request.headers.get("authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  if (token.length < 40 || token.length > 160) return null;
  const tokenHash = await digest(token + "|" + requiredSecret(env, "TOKEN_PEPPER"));
  const legacyTokenHash = await digestBase64(token);
  const device = await db.prepare(
    "SELECT d.token_hash, d.matric, d.email, s.full_name " +
    "FROM devices d JOIN students s ON s.matric = d.matric " +
    "WHERE (d.token_hash = ? OR d.token_hash = ?) AND d.revoked_at IS NULL AND d.local_revoked_at IS NULL AND s.active = 1 " +
    "AND s.email = d.email COLLATE NOCASE"
  ).bind(tokenHash, legacyTokenHash).first();
  if (device) {
    await db.prepare("UPDATE devices SET last_seen_at = ? WHERE token_hash = ? AND last_seen_at < ?")
      .bind(new Date().toISOString(), device.token_hash, addMinutes(new Date().toISOString(), -15)).run();
  }
  return device || null;
}

async function getMe(request, env, db, requestId) {
  const device = await requireDevice(request, env, db);
  if (!device) return fail("Peranti ini belum didaftarkan. Sila daftar atau sahkan semula e-mel anda.", 401, requestId, "DEVICE_NOT_REGISTERED");
  const rows = await db.prepare(
    "SELECT class_code AS classTab, session_type AS type FROM enrolments " +
    "WHERE matric = ? AND active = 1 ORDER BY class_code, session_type"
  ).bind(device.matric).all();
  return json({
    ok: true,
    profile: { matric: device.matric, name: device.full_name, email: device.email, classTabs: rows.results || [] }
  }, 200, requestId);
}

async function getSessions(request, env, db, requestId) {
  const device = await requireDevice(request, env, db);
  if (!device) return fail("Peranti ini belum didaftarkan. Sila daftar semula.", 401, requestId, "DEVICE_NOT_REGISTERED");

  const now = new Date();
  const nowIso = now.toISOString();
  const dateKey = malaysiaDate(now);
  const weekday = malaysiaWeekday(now);
  const appConfig = await getAppConfig(db);
  const teachingDateAllowed = isTeachingDateAllowed(dateKey, appConfig);
  const enrolments = await db.prepare(
    "SELECT class_code, session_type FROM enrolments WHERE matric = ? AND active = 1"
  ).bind(device.matric).all();
  const keys = new Set((enrolments.results || []).map(x => x.class_code + "|" + x.session_type));
  const rules = await db.prepare(
    "SELECT * FROM session_rules WHERE active = 1 AND weekday = ? " +
    "AND (valid_from IS NULL OR valid_from <= ?) AND (valid_until IS NULL OR valid_until >= ?)"
  ).bind(weekday, dateKey, dateKey).all();

  const sessions = [];
  for (const rule of rules.results || []) {
    if (!teachingDateAllowed) break;
    if (!keys.has(rule.class_code + "|" + rule.session_type)) continue;
    const startsAt = localDateTimeIso(dateKey, rule.start_time);
    const endsAt = localDateTimeIso(dateKey, rule.end_time);
    const openFrom = addMinutes(startsAt, -Number(rule.open_min_before || 0));
    const closeAt = addMinutes(endsAt, Number(rule.close_min_after || 0));
    if (Date.parse(nowIso) < Date.parse(openFrom) || Date.parse(nowIso) > Date.parse(closeAt)) continue;
    sessions.push({
      id: rule.rule_id + "|" + rule.class_code + "|" + dateKey,
      ruleId: rule.rule_id,
      classCode: rule.class_code,
      sessionType: rule.session_type,
      sessionDate: dateKey,
      startsAt: startsAt,
      endsAt: endsAt,
      openFrom: openFrom,
      closeAt: closeAt,
      manual: false,
      bkpTargetRule: rule.bkp_target_rule
    });
  }

  const manual = await db.prepare(
    "SELECT id, class_code, session_type, session_date, starts_at, ends_at, open_from, close_at, " +
    "replacement_dates_json, notes FROM sessions WHERE is_manual = 1 AND status = 'OPEN' " +
    "AND open_from <= ? AND close_at >= ?"
  ).bind(nowIso, nowIso).all();
  for (const s of manual.results || []) {
    if (!keys.has(s.class_code + "|" + s.session_type)) continue;
    sessions.push({
      id: s.id, classCode: s.class_code, sessionType: s.session_type,
      sessionDate: s.session_date, startsAt: s.starts_at, endsAt: s.ends_at,
      openFrom: s.open_from, closeAt: s.close_at, manual: true,
      replacementForDates: JSON.parse(s.replacement_dates_json || "[]"), notes: s.notes || ""
    });
  }

  sessions.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  return json({ ok: true, sessions: sessions }, 200, requestId);
}

async function resolveSession(sessionId, db) {
  const stored = await db.prepare("SELECT * FROM sessions WHERE id = ?").bind(sessionId).first();
  if (stored && (stored.is_manual || stored.status !== "OPEN")) return stored;
  const parts = String(sessionId).split("|");
  if (parts.length !== 3) return null;
  const ruleId = parts[0];
  const classCode = parts[1];
  const dateKey = parts[2];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
  const rule = await db.prepare("SELECT * FROM session_rules WHERE rule_id = ? AND class_code = ? AND active = 1")
    .bind(ruleId, classCode).first();
  if (!rule) return null;
  const appConfig = await getAppConfig(db);
  if (!isTeachingDateAllowed(dateKey, appConfig)) return null;
  const date = new Date(dateKey + "T12:00:00+08:00");
  if (malaysiaWeekday(date) !== rule.weekday) return null;
  if (rule.valid_from && dateKey < rule.valid_from) return null;
  if (rule.valid_until && dateKey > rule.valid_until) return null;
  return scheduledSession(rule, dateKey);
}

async function ensureSessionRow(db, session, createdBy) {
  await db.prepare(
    "INSERT OR IGNORE INTO sessions " +
    "(id, rule_id, class_code, session_type, session_date, starts_at, ends_at, open_from, close_at, status, is_manual, replacement_dates_json, notes, created_by, created_at, bkp_target_rule) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?)"
  ).bind(
    session.id, session.rule_id || null, session.class_code, session.session_type,
    session.session_date, session.starts_at, session.ends_at, session.open_from,
    session.close_at, Number(session.is_manual || 0), session.replacement_dates_json || "[]",
    session.notes || "", createdBy || "SYSTEM", new Date().toISOString(), session.bkp_target_rule || "SAME_DATE"
  ).run();
}

async function createManualReview(db, device, session, gps, reason) {
  const now = new Date().toISOString();
  const requestId = crypto.randomUUID();
  await ensureSessionRow(db, session, "STUDENT");
  await db.prepare(
    "INSERT OR IGNORE INTO manual_review " +
    "(request_id, session_id, matric, full_name, class_code, requested_at, reason, gps_status, gps_accuracy_m, gps_distance_m, decision) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')"
  ).bind(
    requestId, session.id, device.matric, device.full_name, session.class_code,
    now, reason, gps.status, gps.accuracy, gps.distance
  ).run();
  const existing = await db.prepare(
    "SELECT request_id, decision FROM manual_review WHERE session_id = ? AND matric = ?"
  ).bind(session.id, device.matric).first();
  return json({
    ok: true,
    status: "PENDING_MANUAL",
    requestId: existing.request_id,
    decision: existing.decision,
    message: "Permintaan anda sedang menunggu pengesahan pensyarah."
  }, 202);
}

async function manualRequest(request, env, db, requestId) {
  const device = await requireDevice(request, env, db);
  if (!device) return fail("Peranti ini belum didaftarkan. Sila daftar semula.", 401, requestId, "DEVICE_NOT_REGISTERED");
  const body = await readJson(request);
  const session = await resolveSession(String(body.sessionId || "").trim(), db);
  if (!session || session.status !== "OPEN") return fail("Sesi ini tidak dibuka sekarang atau bukan untuk kelas anda.", 404, requestId, "SESSION_NOT_OPEN");
  const now = Date.now();
  if (Date.parse(session.open_from) > now || Date.parse(session.close_at) < now) {
    return fail("Sesi ini berada di luar tempoh kehadiran.", 409, requestId, "SESSION_OUTSIDE_WINDOW");
  }
  const enrolled = await db.prepare(
    "SELECT 1 AS ok FROM enrolments WHERE matric = ? AND class_code = ? AND session_type = ? AND active = 1"
  ).bind(device.matric, session.class_code, session.session_type).first();
  if (!enrolled) return fail("Anda tidak berdaftar untuk kelas ini.", 403, requestId, "NOT_ENROLLED");
  const existing = await db.prepare("SELECT id, status, checked_in_at FROM attendance WHERE session_id = ? AND matric = ?")
    .bind(session.id, device.matric).first();
  if (existing) return json({ ok: true, status: "ALREADY_RECORDED", attendance: existing, message: "Kehadiran anda telah direkodkan sebelum ini." }, 200, requestId);
  return await createManualReview(
    db, device, session,
    { status: "NOT_PROVIDED", accuracy: null, distance: null },
    "Pelajar memohon pengesahan kehadiran secara manual."
  );
}

async function checkIn(request, env, db, requestId) {
  const device = await requireDevice(request, env, db);
  if (!device) return fail("Peranti ini belum didaftarkan. Sila daftar semula.", 401, requestId, "DEVICE_NOT_REGISTERED");
  const body = await readJson(request);
  const sessionId = String(body.sessionId || "").trim();
  if (!sessionId) return fail("Sesi kehadiran tidak sah.", 400, requestId, "INVALID_SESSION");

  const existing = await db.prepare(
    "SELECT id, status, checked_in_at FROM attendance WHERE session_id = ? AND matric = ?"
  ).bind(sessionId, device.matric).first();
  if (existing) {
    return json({
      ok: true, status: "ALREADY_RECORDED",
      attendance: existing,
      message: "Kehadiran anda telah direkodkan sebelum ini."
    }, 200, requestId);
  }

  const session = await resolveSession(sessionId, db);
  if (!session || session.status !== "OPEN") return fail("Sesi ini tidak dibuka sekarang atau bukan untuk kelas anda.", 404, requestId, "SESSION_NOT_OPEN");
  const now = new Date();
  const nowIso = now.toISOString();
  if (Date.parse(session.open_from) > now.getTime() || Date.parse(session.close_at) < now.getTime()) {
    return fail("Sesi ini berada di luar tempoh kehadiran.", 409, requestId, "SESSION_OUTSIDE_WINDOW");
  }

  const enrolled = await db.prepare(
    "SELECT 1 AS ok FROM enrolments WHERE matric = ? AND class_code = ? AND session_type = ? AND active = 1"
  ).bind(device.matric, session.class_code, session.session_type).first();
  if (!enrolled) return fail("Anda tidak berdaftar untuk kelas ini.", 403, requestId, "NOT_ENROLLED");

  const lat = body.lat === null || body.lat === undefined || body.lat === "" ? NaN : Number(body.lat);
  const lng = body.lng === null || body.lng === undefined || body.lng === "" ? NaN : Number(body.lng);
  const accuracy = body.accuracy === null || body.accuracy === undefined || body.accuracy === "" ? NaN : Number(body.accuracy);
  const validGps = Number.isFinite(lat) && Number.isFinite(lng) && Number.isFinite(accuracy) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && accuracy >= 0;

  const appConfig = await getAppConfig(db);
  const maxAccuracy = Number(appConfig.GPS_ACCURACY_MAX_M || env.MAX_ACCURACY_M || 100);
  const radius = Number(appConfig.GEOFENCE_RADIUS_M || env.GEOFENCE_RADIUS_M || 150);
  const zones = [
    { name: "LECTURE_TUTORIAL", lat: Number(appConfig.LECTURE_LAT || env.LECTURE_LAT), lng: Number(appConfig.LECTURE_LNG || env.LECTURE_LNG) },
    { name: "LAB", lat: Number(appConfig.LAB_LAT || env.LAB_LAT), lng: Number(appConfig.LAB_LNG || env.LAB_LNG) }
  ].filter(z => Number.isFinite(z.lat) && Number.isFinite(z.lng));

  let nearest = null;
  if (validGps && zones.length) {
    nearest = zones.map(z => ({ name: z.name, distance: haversine(lat, lng, z.lat, z.lng) }))
      .sort((a, b) => a.distance - b.distance)[0];
  }
  if (!zones.length) return fail("Tetapan lokasi kampus belum lengkap. Hubungi pentadbir sistem.", 503, requestId, "GEOFENCE_NOT_CONFIGURED");
  if (!validGps || accuracy > maxAccuracy || !nearest || nearest.distance > radius) {
    const reason = !validGps ? "GPS tidak dapat memberikan lokasi yang sah." :
      accuracy > maxAccuracy ? "Ketepatan GPS melebihi " + maxAccuracy + " meter." :
      "Lokasi berada di luar radius kampus yang dibenarkan.";
    const gps = {
      status: !validGps ? "INVALID_GPS" : nearest ? nearest.name : "UNKNOWN",
      accuracy: validGps ? accuracy : null,
      distance: nearest ? Math.round(nearest.distance) : null
    };
    return await createManualReview(db, device, session, gps, reason);
  }

  await ensureSessionRow(db, session, "STUDENT");
  const attendanceId = crypto.randomUUID();
  const outboxId = crypto.randomUUID();
  const payloadJson = JSON.stringify({
    attendanceId: attendanceId,
    sessionId: session.id,
    matric: device.matric,
    fullName: device.full_name,
    classCode: session.class_code,
    sessionType: session.session_type,
    sessionDate: session.session_date,
    ruleId: session.rule_id || "",
    startsAt: session.starts_at,
    endsAt: session.ends_at,
    openFrom: session.open_from,
    closeAt: session.close_at,
    notes: session.notes || "",
    checkedInAt: nowIso,
    gpsLat: lat,
    gpsLng: lng,
    gpsAccuracyM: accuracy,
    distanceM: Math.round(nearest.distance),
    gpsZone: nearest.name,
    status: "APPROVED_GPS",
    manual: Number(session.is_manual || 0) === 1,
    replacementForDates: JSON.parse(session.replacement_dates_json || "[]"),
    bkpTargetRule: session.bkp_target_rule || "SAME_DATE"
  });

  const results = await db.batch([
    db.prepare(
      "INSERT OR IGNORE INTO attendance " +
      "(id, session_id, matric, full_name, class_code, session_type, checked_in_at, gps_lat, gps_lng, gps_accuracy_m, distance_m, gps_zone, status, bkp_sync_status, notes) " +
      "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED_GPS', 'PENDING', ? " +
      "WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ? AND status = 'OPEN')"
    ).bind(
      attendanceId, session.id, device.matric, device.full_name, session.class_code,
      session.session_type, nowIso, lat, lng, accuracy, Math.round(nearest.distance),
      nearest.name, "Lokasi memenuhi semakan radius dan ketepatan GPS.", session.id
    ),
    db.prepare(
      "INSERT OR IGNORE INTO sync_outbox " +
      "(id, dedupe_key, event_type, payload_json, status, attempts, created_at, next_attempt_at) " +
      "SELECT ?, 'attendance:' || a.id, 'BKP_MARK_PRESENT', ?, 'PENDING', 0, ?, ? " +
      "FROM attendance a WHERE a.id = ?"
    ).bind(outboxId, payloadJson, nowIso, nowIso, attendanceId),
    db.prepare(
      "SELECT id, session_id, matric, status, checked_in_at, bkp_sync_status " +
      "FROM attendance WHERE session_id = ? AND matric = ?"
    ).bind(session.id, device.matric)
  ]);

  const attendance = results[2] && results[2].results && results[2].results[0];
  if (!attendance) return fail("Sesi ini telah ditutup.", 409, requestId, "SESSION_NOT_OPEN");

  if (Number(results[0] && results[0].meta && results[0].meta.changes || 0) === 1) {
    await db.prepare(
      "INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json, created_at) " +
      "VALUES (?, ?, 'CHECK_IN_GPS', 'ATTENDANCE', ?, ?, ?)"
    ).bind(
      crypto.randomUUID(), device.email, attendance.id,
      JSON.stringify({ classCode: session.class_code, sessionType: session.session_type, gpsZone: nearest.name, accuracyM: accuracy }),
      nowIso
    ).run();
  }

  return json({
    ok: true,
    status: Number(results[0] && results[0].meta && results[0].meta.changes || 0) === 1 ? "RECORDED" : "ALREADY_RECORDED",
    attendance: attendance,
    bkp: { status: "PENDING", message: "Kehadiran disimpan. Penyegerakan BKP akan diproses secara berasingan." },
    message: "Kehadiran berjaya direkodkan. Terima kasih!"
  }, 201, requestId);
}

function decodeBase64Url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const raw = atob(padded);
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

async function requireAdmin(request, env) {
  const token = request.headers.get("cf-access-jwt-assertion") || "";
  if (!token) throw new Error("ADMIN_ACCESS_REQUIRED");
  const team = String(env.CF_ACCESS_TEAM_DOMAIN || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
  const audience = String(env.CF_ACCESS_AUD || "");
  if (!team || !audience) throw new Error("ADMIN_ACCESS_NOT_CONFIGURED");

  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("INVALID_ADMIN_TOKEN");
  const header = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1])));
  if (header.alg !== "RS256" || !header.kid) throw new Error("INVALID_ADMIN_TOKEN");
  if (claims.iss !== "https://" + team || Number(claims.exp || 0) <= Date.now() / 1000) {
    throw new Error("INVALID_ADMIN_TOKEN");
  }
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(audience)) throw new Error("INVALID_ADMIN_TOKEN");

  const jwksResponse = await fetch("https://" + team + "/cdn-cgi/access/certs", { cf: { cacheTtl: 300 } });
  if (!jwksResponse.ok) throw new Error("ADMIN_KEY_LOOKUP_FAILED");
  const jwks = await jwksResponse.json();
  const jwk = (jwks.keys || []).find(k => k.kid === header.kid);
  if (!jwk) throw new Error("INVALID_ADMIN_TOKEN");
  const key = await crypto.subtle.importKey(
    "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]
  );
  const signed = new TextEncoder().encode(parts[0] + "." + parts[1]);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decodeBase64Url(parts[2]), signed);
  if (!valid) throw new Error("INVALID_ADMIN_TOKEN");

  const email = String(claims.email || "").trim().toLowerCase();
  const allowed = String(env.ADMIN_EMAILS || "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean);
  if (!email || !allowed.includes(email)) throw new Error("ADMIN_NOT_AUTHORIZED");
  return email;
}

async function adminReplacementDates(env, request, requestId) {
  const url = new URL(request.url);
  const classCode = String(url.searchParams.get("classCode") || "").trim().toUpperCase();
  const type = String(url.searchParams.get("type") || "").trim().toUpperCase();
  if (!classCode || !["LECTURE","TUTORIAL","PRACTICAL"].includes(type)) {
    return fail("Pilih kelas dan jenis sesi yang sah.", 400, requestId, "INVALID_CLASS");
  }
  const result = await callGasDispatch(env, "cloudflareGetReplacementDatesV1", [classCode, type]);
  return json({ ok: true, options: result }, 200, requestId);
}

async function adminClasses(db, requestId) {
  const rows = await db.prepare(
    "SELECT class_code AS classCode, session_type AS sessionType, COUNT(*) AS students " +
    "FROM enrolments WHERE active = 1 GROUP BY class_code, session_type ORDER BY class_code, session_type"
  ).all();
  return json({ ok: true, classes: rows.results || [] }, 200, requestId);
}

async function adminPendingReviews(db, requestId) {
  const rows = await db.prepare(
    "SELECT r.request_id, r.session_id, r.matric, r.full_name, r.class_code, r.requested_at, " +
    "r.reason, r.gps_status, r.gps_accuracy_m, r.gps_distance_m, s.session_type, s.session_date, " +
    "s.is_manual FROM manual_review r JOIN sessions s ON s.id = r.session_id " +
    "WHERE r.decision = 'PENDING' ORDER BY r.requested_at"
  ).all();
  return json({ ok: true, requests: rows.results || [] }, 200, requestId);
}

async function adminOpenSessions(db, requestId) {
  const rows = await db.prepare(
    "SELECT id, class_code, session_type, session_date, starts_at, ends_at, close_at, notes " +
    "FROM sessions WHERE is_manual = 1 AND status = 'OPEN' AND close_at >= ? ORDER BY created_at DESC"
  ).bind(new Date().toISOString()).all();
  return json({ ok: true, sessions: rows.results || [] }, 200, requestId);
}

async function adminOverview(db, requestId, adminEmail) {
  const row = await db.prepare(
    "SELECT (SELECT COUNT(*) FROM students WHERE active = 1) AS students, " +
    "(SELECT COUNT(*) FROM enrolments WHERE active = 1) AS enrolments, " +
    "(SELECT COUNT(*) FROM attendance) AS attendance, " +
    "(SELECT COUNT(*) FROM manual_review WHERE decision = 'PENDING') AS pendingManual, " +
    "(SELECT COUNT(*) FROM sync_outbox WHERE status IN ('PENDING','RETRY','PROCESSING')) AS pendingBkp, " +
    "(SELECT COUNT(*) FROM sync_outbox WHERE status = 'REVIEW') AS bkpReview"
  ).first();
  return json({ ok: true, counts: row, admin: adminEmail }, 200, requestId);
}

async function adminRoster(db, request, requestId) {
  const url = new URL(request.url);
  const classCode = String(url.searchParams.get("classCode") || "").trim();
  const type = String(url.searchParams.get("type") || "").trim().toUpperCase();
  if (!classCode || !["LECTURE","TUTORIAL","PRACTICAL"].includes(type)) {
    return fail("Pilih kelas dan jenis sesi yang sah.", 400, requestId, "INVALID_CLASS");
  }
  const rows = await db.prepare(
    "SELECT s.matric, s.full_name, s.email, s.active, e.active AS enrolled, " +
    "a.status AS attendance_status, a.checked_in_at, a.bkp_sync_status " +
    "FROM enrolments e JOIN students s ON s.matric = e.matric " +
    "LEFT JOIN attendance a ON a.matric = s.matric AND a.class_code = e.class_code " +
    "AND a.session_type = e.session_type AND a.session_id = (" +
    "SELECT id FROM sessions WHERE class_code = e.class_code AND session_type = e.session_type " +
    "AND status IN ('OPEN','CLOSED','FINALIZED') ORDER BY session_date DESC LIMIT 1) " +
    "WHERE e.class_code = ? AND e.session_type = ? ORDER BY s.full_name"
  ).bind(classCode, type).all();
  return json({ ok: true, classCode: classCode, sessionType: type, students: rows.results || [] }, 200, requestId);
}

async function adminOpenManualSession(env, db, request, requestId, adminEmail) {
  const body = await readJson(request);
  const classCode = String(body.classCode || "").trim().toUpperCase();
  const type = String(body.sessionType || "").trim().toUpperCase();
  const duration = Number(body.durationMinutes || 60);
  if (!classCode || !["LECTURE","TUTORIAL","PRACTICAL"].includes(type) || ![30,60,90,120,150,180].includes(duration)) {
    return fail("Maklumat kelas gantian tidak sah.", 400, requestId, "INVALID_MANUAL_SESSION");
  }

  const count = await db.prepare(
    "SELECT COUNT(*) AS total FROM enrolments WHERE class_code = ? AND session_type = ? AND active = 1"
  ).bind(classCode, type).first();
  if (!Number(count && count.total || 0)) return fail("Tiada pelajar aktif berdaftar untuk kelas ini.", 404, requestId, "CLASS_NOT_FOUND");

  const replacementDates = Array.isArray(body.replacementForDates)
    ? [...new Set(body.replacementForDates.map(x => String(x).trim()).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x)))].sort()
    : [];
  if (!replacementDates.length || replacementDates.length > 12) {
    return fail("Pilih antara 1 hingga 12 tarikh BKP asal yang sah.", 400, requestId, "REPLACEMENT_DATES_REQUIRED");
  }

  // Revalidate against the real BKP date headers on the server; the browser list is not trusted.
  let officialDates;
  try {
    const options = await callGasDispatch(env, "cloudflareGetReplacementDatesV1", [classCode, type]);
    officialDates = new Set(Array.isArray(options.dates) ? options.dates : []);
  } catch (error) {
    console.error("BKP date validation unavailable", requestId, error && error.message ? error.message : "validation error");
    return fail("Tarikh BKP rasmi tidak dapat disahkan sekarang. Sesi tidak dibuka; cuba semula.", 503, requestId, "BKP_DATE_VALIDATION_UNAVAILABLE");
  }
  if (!replacementDates.every(date => officialDates.has(date))) {
    return fail("Satu atau lebih tarikh tiada dalam lajur tarikh BKP rasmi kelas ini.", 400, requestId, "INVALID_BKP_REPLACEMENT_DATE");
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const sessionDate = malaysiaDate(now);
  const appConfig = await getAppConfig(db);
  if (!isTeachingDateAllowed(sessionDate, appConfig)) {
    return fail("Tarikh hari ini berada dalam cuti atau tempoh pengajaran yang dikecualikan.", 409, requestId, "NON_TEACHING_DATE");
  }

  const localClock = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kuala_Lumpur", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).format(now);
  const clockParts = localClock.split(":").map(Number);
  if (clockParts[0] * 60 + clockParts[1] + duration >= 1440) {
    return fail("Tempoh sesi tidak boleh melangkaui tengah malam.", 400, requestId, "SESSION_CROSSES_MIDNIGHT");
  }

  const weekday = malaysiaWeekday(now);
  const scheduledRules = await db.prepare(
    "SELECT * FROM session_rules WHERE class_code = ? AND session_type = ? AND active = 1 AND weekday = ? " +
    "AND (valid_from IS NULL OR valid_from <= ?) AND (valid_until IS NULL OR valid_until >= ?)"
  ).bind(classCode, type, weekday, sessionDate, sessionDate).all();
  for (const rule of scheduledRules.results || []) {
    const scheduledOpen = addMinutes(localDateTimeIso(sessionDate, rule.start_time), -Number(rule.open_min_before || 0));
    const scheduledClose = addMinutes(localDateTimeIso(sessionDate, rule.end_time), Number(rule.close_min_after || 0));
    if (Date.parse(scheduledOpen) <= now.getTime() && Date.parse(scheduledClose) >= now.getTime()) {
      return fail("Kelas ini sudah mempunyai sesi berjadual yang aktif. Tutup atau tunggu sesi tersebut tamat dahulu.", 409, requestId, "SCHEDULED_SESSION_ACTIVE");
    }
  }

  const existingManual = await db.prepare(
    "SELECT id FROM sessions WHERE class_code = ? AND session_type = ? AND is_manual = 1 " +
    "AND status = 'OPEN' AND open_from <= ? AND close_at >= ? LIMIT 1"
  ).bind(classCode, type, nowIso, nowIso).first();
  if (existingManual) return fail("Sesi gantian kelas ini masih aktif.", 409, requestId, "MANUAL_SESSION_ALREADY_OPEN");

  const startsAt = nowIso;
  const endsAt = new Date(now.getTime() + duration * 60000).toISOString();
  // Match V11 manual-session semantics: check-in closes at the selected end time.
  const closeAt = endsAt;
  const id = "MANUAL|" + classCode + "|" + sessionDate + "|" + crypto.randomUUID();
  const note = String(body.notes || "").trim().slice(0, 500);
  const sessionNote = "SESI GANTIAN dibuka melalui Cloudflare. Menggantikan tarikh BKP: " +
    replacementDates.join("; ") + "." + (note ? " Catatan: " + note : "");

  const sessionPayload = {
    action: "OPEN", sessionId: id, ruleId: "MANUAL", classCode, sessionType: type,
    sessionDate, startsAt, endsAt, openFrom: startsAt, closeAt,
    replacementForDates: replacementDates, notes: sessionNote
  };
  const [opened] = await db.batch([
    db.prepare(
      "INSERT INTO sessions (id, class_code, session_type, session_date, starts_at, ends_at, open_from, close_at, " +
      "is_manual, replacement_dates_json, notes, created_by, created_at) " +
      "SELECT ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ? WHERE NOT EXISTS (" +
      "SELECT 1 FROM sessions WHERE class_code = ? AND session_type = ? AND is_manual = 1 AND status = 'OPEN' " +
      "AND open_from <= ? AND close_at >= ?)"
    ).bind(id, classCode, type, sessionDate, startsAt, endsAt, startsAt, closeAt,
      JSON.stringify(replacementDates), sessionNote, adminEmail, startsAt, classCode, type, startsAt, startsAt),
    db.prepare(
      "INSERT INTO sync_outbox (id, dedupe_key, event_type, payload_json, created_at, next_attempt_at) " +
      "SELECT ?, ?, 'SESSION_OPEN', ?, ?, ? FROM sessions WHERE id = ?"
    ).bind(crypto.randomUUID(), "session-open:" + id, JSON.stringify(sessionPayload), startsAt, startsAt, id),
    db.prepare(
      "INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json, created_at) " +
      "SELECT ?, ?, 'MANUAL_SESSION_OPENED', 'SESSION', id, ?, ? FROM sessions WHERE id = ?"
    ).bind(crypto.randomUUID(), adminEmail, JSON.stringify({ replacementDates, durationMinutes: duration }), startsAt, id)
  ]);
  if (!opened.meta.changes) return fail("Sesi gantian kelas ini masih aktif.", 409, requestId, "MANUAL_SESSION_ALREADY_OPEN");

  return json({ ok: true, sessionId: id, startsAt: startsAt, endsAt: endsAt, message: "Sesi gantian berjaya dibuka." }, 201, requestId);
}

async function adminCloseManualSession(db, request, requestId, adminEmail) {
  const body = await readJson(request);
  const id = String(body.sessionId || "").trim();
  if (!id) return fail("ID sesi tidak sah.", 400, requestId, "INVALID_SESSION");
  const session = await db.prepare("SELECT * FROM sessions WHERE id = ? AND is_manual = 1").bind(id).first();
  if (!session) return fail("Sesi gantian tidak ditemui.", 404, requestId, "SESSION_NOT_FOUND");
  const now = new Date().toISOString();
  const closePayload = {
    action: "CLOSE", sessionId: session.id, classCode: session.class_code,
    sessionType: session.session_type, sessionDate: session.session_date,
    startsAt: session.starts_at, endsAt: session.ends_at,
    openFrom: session.open_from, closeAt: session.close_at,
    replacementForDates: JSON.parse(session.replacement_dates_json || "[]"),
    notes: session.notes || "", closedAt: now
  };
  const persistenceId = crypto.randomUUID();
  const [closed] = await db.batch([
    db.prepare("UPDATE sessions SET status = 'CLOSED', closed_at = ? WHERE id = ? AND is_manual = 1 AND status = 'OPEN'")
      .bind(now, id),
    db.prepare(
      "INSERT INTO sync_outbox (id, dedupe_key, event_type, payload_json, created_at, next_attempt_at) " +
      "SELECT ?, ?, 'SESSION_CLOSE', ?, ?, ? WHERE changes() = 1 ON CONFLICT(dedupe_key) DO NOTHING"
    ).bind(persistenceId, "session-close:" + id, JSON.stringify(closePayload), now, now),
    db.prepare(
      "INSERT INTO audit_log (id, actor, action, entity_type, entity_id, created_at) " +
      "SELECT ?, ?, 'MANUAL_SESSION_CLOSED', 'SESSION', ?, ? FROM sync_outbox WHERE id = ?"
    ).bind(crypto.randomUUID(), adminEmail, id, now, persistenceId)
  ]);
  if (!closed.meta.changes) return fail("Sesi gantian telah ditutup.", 409, requestId, "SESSION_NOT_OPEN");
  return json({ ok: true, message: "Sesi gantian telah ditutup." }, 200, requestId);
}

async function adminDecideManual(db, request, requestId, adminEmail) {
  const body = await readJson(request);
  const reviewId = String(body.requestId || "").trim();
  const decision = String(body.decision || "").trim().toUpperCase();
  const note = String(body.note || "").slice(0, 500);
  if (!reviewId || !["APPROVED","REJECTED"].includes(decision)) return fail("Keputusan semakan tidak sah.", 400, requestId, "INVALID_DECISION");
  const review = await db.prepare(
    "SELECT * FROM manual_review WHERE request_id = ? AND decision = 'PENDING'"
  ).bind(reviewId).first();
  if (!review) return fail("Permintaan tidak ditemui atau telah diproses.", 404, requestId, "REVIEW_NOT_PENDING");

  const now = new Date().toISOString();
  if (decision === "REJECTED") {
    const [result] = await db.batch([
      db.prepare(
        "UPDATE manual_review SET decision = 'REJECTED', decided_by = ?, decided_at = ?, admin_note = ? " +
        "WHERE request_id = ? AND decision = 'PENDING'"
      ).bind(adminEmail, now, note, reviewId),
      db.prepare(
        "INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json, created_at) " +
        "SELECT ?, ?, 'MANUAL_REJECTED', 'REVIEW', ?, ?, ? WHERE changes() = 1"
      ).bind(crypto.randomUUID(), adminEmail, reviewId, JSON.stringify({ note }), now)
    ]);
    if (Number(result.meta && result.meta.changes || 0) !== 1) return fail("Permintaan telah diproses oleh pengguna lain.", 409, requestId, "REVIEW_ALREADY_DECIDED");
    return json({ ok: true, decision: decision, message: "Permintaan kehadiran ditolak." }, 200, requestId);
  }

  const session = await db.prepare("SELECT * FROM sessions WHERE id = ?").bind(review.session_id).first();
  if (!session) return fail("Maklumat sesi tidak ditemui.", 404, requestId, "SESSION_NOT_FOUND");
  const attendanceId = crypto.randomUUID();
  const outboxId = crypto.randomUUID();
  const payload = {
    attendanceId: attendanceId, sessionId: session.id, matric: review.matric,
    fullName: review.full_name, classCode: review.class_code, sessionType: session.session_type,
    sessionDate: session.session_date, ruleId: session.rule_id || "",
    startsAt: session.starts_at, endsAt: session.ends_at, openFrom: session.open_from,
    closeAt: session.close_at, notes: session.notes || "", checkedInAt: review.requested_at,
    gpsAccuracyM: review.gps_accuracy_m, distanceM: review.gps_distance_m,
    status: "APPROVED_MANUAL", manual: Number(session.is_manual || 0) === 1,
    replacementForDates: JSON.parse(session.replacement_dates_json || "[]"),
    bkpTargetRule: session.bkp_target_rule || "SAME_DATE"
  };
  const results = await db.batch([
    db.prepare(
      "UPDATE manual_review SET decision = 'APPROVED', decided_by = ?, decided_at = ?, admin_note = ? " +
      "WHERE request_id = ? AND decision = 'PENDING'"
    ).bind(adminEmail, now, note, reviewId),
    db.prepare(
      "INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json, created_at) " +
      "SELECT ?, ?, 'MANUAL_APPROVED', 'REVIEW', ?, ?, ? WHERE changes() = 1"
    ).bind(crypto.randomUUID(), adminEmail, reviewId, JSON.stringify({ note }), now),
    db.prepare(
      "INSERT OR IGNORE INTO attendance " +
      "(id, session_id, matric, full_name, class_code, session_type, checked_in_at, gps_accuracy_m, distance_m, status, bkp_sync_status, notes) " +
      "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED_MANUAL', 'PENDING', ? " +
      "WHERE changes() = 1"
    ).bind(
      attendanceId, session.id, review.matric, review.full_name, review.class_code,
      session.session_type, review.requested_at, review.gps_accuracy_m, review.gps_distance_m,
      note || "Diluluskan secara manual oleh pensyarah."
    ),
    db.prepare(
      "INSERT OR IGNORE INTO sync_outbox " +
      "(id, dedupe_key, event_type, payload_json, status, attempts, created_at, next_attempt_at) " +
      "SELECT ?, 'attendance:' || a.id, 'BKP_MARK_PRESENT', ?, 'PENDING', 0, ?, ? " +
      "FROM attendance a WHERE a.id = ?"
    ).bind(outboxId, JSON.stringify(payload), now, now, attendanceId)
  ]);
  if (Number(results[0] && results[0].meta && results[0].meta.changes || 0) !== 1) {
    return fail("Permintaan telah diproses oleh pengguna lain.", 409, requestId, "REVIEW_ALREADY_DECIDED");
  }
  return json({ ok: true, decision: decision, message: "Kehadiran diluluskan. BKP menunggu penyegerakan." }, 200, requestId);
}

function addImportRow(imports, sql, row) {
  if (!imports.has(sql)) imports.set(sql, []);
  imports.get(sql).push(row);
}

async function rosterSync(request, env, db, requestId) {
  const expected = requiredSecret(env, "ROSTER_SYNC_SECRET");
  const supplied = request.headers.get("x-roster-sync-secret") || "";
  if (!safeEqual(expected, supplied)) return fail("Akses penyegerakan roster tidak dibenarkan.", 403, requestId, "ROSTER_SYNC_FORBIDDEN");
  const body = await readJson(request, 2_000_000);
  const students = Array.isArray(body.students) ? body.students : [];
  const enrolments = Array.isArray(body.enrolments) ? body.enrolments : [];
  const rules = Array.isArray(body.sessionRules) ? body.sessionRules : [];
  const mappings = Array.isArray(body.bkpMappings) ? body.bkpMappings : [];
  const devices = Array.isArray(body.devices) ? body.devices : null;
  const appConfigInput = body.appConfig && typeof body.appConfig === "object" ? body.appConfig : {};
  if (!devices) return fail("Payload penyegerakan peranti tidak lengkap.", 400, requestId, "DEVICE_SYNC_REQUIRED");
  if (students.length > 2000 || enrolments.length > 6000 || rules.length > 300 || mappings.length > 100 || devices.length > 5000) {
    return fail("Saiz data roster melebihi had import.", 413, requestId, "ROSTER_TOO_LARGE");
  }

  const now = new Date().toISOString();
  const imports = new Map();
  for (const s of students) {
    const matric = String(s.matric || "").trim().toUpperCase();
    if (!MATRIC_RE.test(matric)) continue;
    const email = String(s.email || "").trim().toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) continue;
    addImportRow(imports,
      "INSERT INTO students (matric, full_name, email, active, updated_at) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), json_extract(value, '$[4]') FROM json_each(?) WHERE 1 " +
      "ON CONFLICT(matric) DO UPDATE SET full_name = excluded.full_name, " +
      "email = CASE WHEN excluded.email IS NOT NULL AND excluded.email <> '' THEN excluded.email ELSE students.email END, " +
      "active = excluded.active, updated_at = excluded.updated_at"
    , [matric, String(s.fullName || "").trim(), email || null, s.active === false ? 0 : 1, now]);
  }
  for (const e of enrolments) {
    const matric = String(e.matric || "").trim().toUpperCase();
    const classCode = String(e.classCode || "").trim();
    const type = String(e.sessionType || "").trim().toUpperCase();
    if (!MATRIC_RE.test(matric) || !classCode || !["LECTURE","TUTORIAL","PRACTICAL"].includes(type)) continue;
    addImportRow(imports,
      "INSERT INTO enrolments (matric, class_code, session_type, active, updated_at) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), json_extract(value, '$[4]') FROM json_each(?) WHERE 1 " +
      "ON CONFLICT(matric, class_code, session_type) DO UPDATE SET active = excluded.active, updated_at = excluded.updated_at"
    , [matric, classCode, type, e.active === false ? 0 : 1, now]);
  }
  for (const r of rules) {
    const ruleId = String(r.ruleId || "").trim();
    const classCode = String(r.classCode || "").trim();
    const type = String(r.sessionType || "").trim().toUpperCase();
    const weekday = String(r.weekday || "").trim().toUpperCase();
    const start = String(r.startTime || "").trim();
    const end = String(r.endTime || "").trim();
    if (!ruleId || !classCode || !["LECTURE","TUTORIAL","PRACTICAL"].includes(type) ||
        !["MONDAY","TUESDAY","WEDNESDAY","THURSDAY","FRIDAY","SATURDAY","SUNDAY"].includes(weekday) ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(end) || end <= start) continue;
    addImportRow(imports,
      "INSERT INTO session_rules " +
      "(rule_id, class_code, session_type, weekday, start_time, end_time, open_min_before, close_min_after, bkp_target_rule, active, valid_from, valid_until, notes, updated_at) " +
      "SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]'), json_extract(value, '$[6]'), json_extract(value, '$[7]'), json_extract(value, '$[8]'), json_extract(value, '$[9]'), json_extract(value, '$[10]'), json_extract(value, '$[11]'), json_extract(value, '$[12]'), json_extract(value, '$[13]') FROM json_each(?) WHERE 1 " +
      "ON CONFLICT(rule_id) DO UPDATE SET class_code=excluded.class_code, session_type=excluded.session_type, weekday=excluded.weekday, " +
      "start_time=excluded.start_time, end_time=excluded.end_time, open_min_before=excluded.open_min_before, " +
      "close_min_after=excluded.close_min_after, bkp_target_rule=excluded.bkp_target_rule, active=excluded.active, " +
      "valid_from=excluded.valid_from, valid_until=excluded.valid_until, notes=excluded.notes, updated_at=excluded.updated_at"
    , [
      ruleId, classCode, type, weekday, start, end, Number(r.openMinBefore ?? 15),
      Number(r.closeMinAfter ?? 15), String(r.bkpTargetRule || "SAME_DATE"),
      r.active === false ? 0 : 1, r.validFrom || null, r.validUntil || null,
      String(r.notes || "").slice(0, 500), now
    ]);
  }
  for (const m of mappings) {
    const classCode = String(m.classCode || "").trim();
    if (!classCode || !m.workbookId || !m.sourceTab) continue;
    addImportRow(imports,
      "INSERT INTO bkp_mappings " +
      "(class_code, source_workbook_id, source_tab, official_name_col, matric_col, date_header_row, first_data_row, last_data_row, special_rule, notes, updated_at) " +
      "SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]'), json_extract(value, '$[6]'), json_extract(value, '$[7]'), json_extract(value, '$[8]'), json_extract(value, '$[9]'), json_extract(value, '$[10]') FROM json_each(?) WHERE 1 " +
      "ON CONFLICT(class_code) DO UPDATE SET source_workbook_id=excluded.source_workbook_id, source_tab=excluded.source_tab, " +
      "official_name_col=excluded.official_name_col, matric_col=excluded.matric_col, date_header_row=excluded.date_header_row, " +
      "first_data_row=excluded.first_data_row, last_data_row=excluded.last_data_row, special_rule=excluded.special_rule, notes=excluded.notes, updated_at=excluded.updated_at"
    , [
      classCode, String(m.workbookId), String(m.sourceTab), String(m.nameCol || "B"),
      String(m.matricCol || "C"), Number(m.dateHeaderRow || 11), Number(m.firstDataRow || 12),
      Number(m.lastDataRow || 209), String(m.specialRule || "SAME_DATE"), String(m.notes || ""), now
    ]);
  }

  const allowedConfigKeys = [
    "TIMEZONE","SEMESTER_START","SEMESTER_END","GPS_ACCURACY_MAX_M","GEOFENCE_RADIUS_M",
    "LECTURE_LAT","LECTURE_LNG","LAB_LAT","LAB_LNG","EXCLUDED_DATE_RANGES",
    "PUBLIC_HOLIDAY_DATES","TIMETABLE_VALID_FROM","TIMETABLE_VALID_UNTIL"
  ];
  for (const key of allowedConfigKeys) {
    if (appConfigInput[key] === undefined || appConfigInput[key] === null) continue;
    addImportRow(imports,
      "INSERT INTO app_config (config_key, config_value, updated_at) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?) WHERE 1 " +
      "ON CONFLICT(config_key) DO UPDATE SET config_value = excluded.config_value, updated_at = excluded.updated_at"
    , [key, String(appConfigInput[key]), now]);
  }

  // Upsert every V11 device hash with its current active/revoked state.
  let acceptedDevices = 0;
  let activeLegacyDevices = 0;
  for (const d of devices) {
    const tokenHash = String(d.tokenHash || "").trim();
    const matric = String(d.matric || "").trim().toUpperCase();
    const email = String(d.email || "").trim().toLowerCase();
    if (!/^[A-Za-z0-9+/]{43}=$/.test(tokenHash) ||
        !MATRIC_RE.test(matric) || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) continue;
    const createdAt = Number.isFinite(Date.parse(d.createdAt)) ? new Date(d.createdAt).toISOString() : now;
    const lastSeenAt = Number.isFinite(Date.parse(d.lastSeenAt)) ? new Date(d.lastSeenAt).toISOString() : createdAt;
    const isActive = d.active === true;
    const revokedAt = isActive ? null : now;
    addImportRow(imports,
      "INSERT INTO devices (token_hash, matric, email, user_agent, created_at, last_seen_at, revoked_at, source) " +
      "SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]'), json_extract(value, '$[6]'), 'V11' FROM json_each(?) WHERE 1 " +
      "ON CONFLICT(token_hash) DO UPDATE SET matric = excluded.matric, email = excluded.email, " +
      "user_agent = excluded.user_agent, created_at = excluded.created_at, last_seen_at = excluded.last_seen_at, " +
      "revoked_at = excluded.revoked_at, source = 'V11'"
    , [tokenHash, matric, email, String(d.userAgent || "").slice(0, 250), createdAt, lastSeenAt, revokedAt]);
    acceptedDevices++;
    if (isActive) activeLegacyDevices++;
  }

  const statements = [];
  for (const [sql, rows] of imports) {
    let chunk = [];
    let bytes = 2;
    for (const row of rows) {
      const size = new TextEncoder().encode(JSON.stringify(row)).length + 1;
      if (size > 60_000) return fail("Baris roster terlalu besar.", 413, requestId, "ROSTER_ROW_TOO_LARGE");
      if (bytes + size > 60_000) {
        statements.push(db.prepare(sql).bind(JSON.stringify(chunk)));
        chunk = [];
        bytes = 2;
      }
      chunk.push(row);
      bytes += size;
    }
    if (chunk.length) statements.push(db.prepare(sql).bind(JSON.stringify(chunk)));
  }
  statements.push(db.prepare(
    "INSERT INTO audit_log (id, actor, action, entity_type, created_at) VALUES (?, 'V11', 'ROSTER_SYNC', 'ROSTER', ?)"
  ).bind(crypto.randomUUID(), now));
  const results = await db.batch(statements);
  const written = results.slice(0, -1).reduce((total, result) => total + result.meta.changes, 0);
  return json({
    ok: true, received: { students: students.length, enrolments: enrolments.length, rules: rules.length, mappings: mappings.length, legacyDeviceRecords: acceptedDevices, activeLegacyDevices: activeLegacyDevices },
    writes: written, syncedAt: now,
    note: "Official email bindings and V11 device hashes with their active/revoked states were synced privately. Raw device tokens and OTP hashes are never imported; Cloudflare-issued devices are preserved."
  }, 200, requestId);
}

async function studentRecords(request, env, db, requestId, path, method) {
  const device = await requireDevice(request, env, db);
  if (!device) return fail("Peranti belum didaftarkan.", 401, requestId, "DEVICE_NOT_REGISTERED");
  if (path === "/auth/revoke-device" && method === "POST") {
    const now = new Date().toISOString();
    await db.batch([
      db.prepare("UPDATE devices SET local_revoked_at = ? WHERE token_hash = ?").bind(now, device.token_hash),
      db.prepare("INSERT INTO audit_log (id, actor, action, entity_type, entity_id, created_at) VALUES (?, ?, 'DEVICE_REVOKED', 'STUDENT', ?, ?)")
        .bind(crypto.randomUUID(), device.email, device.matric, now)
    ]);
    return json({ ok: true }, 200, requestId);
  }
  const rows = await db.prepare(
    "SELECT s.session_date, s.class_code, s.session_type, a.status, a.checked_in_at, a.bkp_sync_status " +
    "FROM attendance a JOIN sessions s ON s.id = a.session_id WHERE a.matric = ? " +
    "UNION ALL SELECT s.session_date, s.class_code, s.session_type, r.decision, r.requested_at, NULL " +
    "FROM manual_review r JOIN sessions s ON s.id = r.session_id WHERE r.matric = ? " +
    "AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.session_id = r.session_id AND a.matric = r.matric) " +
    "ORDER BY checked_in_at DESC LIMIT 100"
  ).bind(device.matric, device.matric).all();
  return json({ ok: true, records: rows.results }, 200, requestId);
}

async function adminAttendanceSummary(request, db, requestId) {
  const params = new URL(request.url).searchParams;
  const type = String(params.get("type") || "LECTURE").trim().toUpperCase();
  const date = String(params.get("date") || malaysiaDate(new Date())).trim();
  const classCode = String(params.get("classCode") || "").trim().toUpperCase();

  if (!["LECTURE", "TUTORIAL", "PRACTICAL"].includes(type) ||
      !/^\\d{4}-\\d{2}-\\d{2}$/.test(date)) {
    return fail("Jenis sesi atau tarikh tidak sah.", 400, requestId, "INVALID_ATTENDANCE_FILTER");
  }
  const dateObject = new Date(date + "T12:00:00+08:00");
  if (!Number.isFinite(dateObject.getTime()) || malaysiaDate(dateObject) !== date) {
    return fail("Tarikh tidak sah.", 400, requestId, "INVALID_ATTENDANCE_DATE");
  }
  if (type !== "LECTURE" && !classCode) {
    return fail("Pilih kelas untuk melihat kehadiran tutorial atau amali.", 400, requestId, "CLASS_REQUIRED");
  }
  if (classCode) {
    const enrolled = await db.prepare(
      "SELECT 1 AS ok FROM enrolments WHERE class_code = ? AND session_type = ? AND active = 1 LIMIT 1"
    ).bind(classCode, type).first();
    if (!enrolled) return fail("Kelas tidak ditemui dalam enrolmen aktif.", 404, requestId, "CLASS_NOT_FOUND");
  }

  const sessionMap = new Map();
  const appConfig = await getAppConfig(db);
  if (isTeachingDateAllowed(date, appConfig)) {
    const weekday = malaysiaWeekday(dateObject);
    const rules = await db.prepare(
      "SELECT * FROM session_rules WHERE active = 1 AND session_type = ? AND weekday = ? " +
      "AND (valid_from IS NULL OR valid_from <= ?) AND (valid_until IS NULL OR valid_until >= ?) " +
      "ORDER BY class_code, start_time"
    ).bind(type, weekday, date, date).all();
    for (const rule of rules.results || []) {
      const session = scheduledSession(rule, date);
      sessionMap.set(session.id, session);
    }
  }

  const stored = await db.prepare(
    "SELECT id, rule_id, class_code, session_type, session_date, starts_at, ends_at, close_at, " +
    "status, is_manual, notes FROM sessions WHERE session_date = ? AND session_type = ? AND status <> 'CANCELLED'"
  ).bind(date, type).all();
  for (const session of stored.results || []) sessionMap.set(session.id, session);

  const sessions = [...sessionMap.values()].filter(session =>
    !classCode || String(session.class_code).toUpperCase() === classCode
  );
  const byClass = new Map();
  for (const session of sessions) {
    const code = String(session.class_code || "").trim().toUpperCase();
    if (!code) continue;
    if (!byClass.has(code)) byClass.set(code, []);
    byClass.get(code).push(session);
  }

  if (!byClass.size) {
    return json({
      ok: true, date, sessionType: type, mode: type === "LECTURE" && !classCode ? "OVERALL" : "CLASS",
      totals: { total: 0, present: 0, pending: 0, absent: 0, notRecorded: 0, attendanceRate: 0 },
      classes: [], message: "Tiada sesi dijadualkan untuk pilihan ini."
    }, 200, requestId);
  }

  const rosterRows = await db.prepare(
    "SELECT e.class_code AS classCode, s.matric, s.full_name AS fullName " +
    "FROM enrolments e JOIN students s ON s.matric = e.matric " +
    "WHERE e.session_type = ? AND e.active = 1 AND s.active = 1 " +
    "ORDER BY e.class_code, s.full_name"
  ).bind(type).all();

  const sessionIds = sessions.map(session => String(session.id));
  const placeholders = sessionIds.map(() => "?").join(",");
  const attendanceRows = await db.prepare(
    "SELECT session_id, class_code, matric, status, checked_in_at, bkp_sync_status " +
    "FROM attendance WHERE session_id IN (" + placeholders + ")"
  ).bind(...sessionIds).all();
  const reviewRows = await db.prepare(
    "SELECT session_id, class_code, matric, decision, requested_at " +
    "FROM manual_review WHERE decision = 'PENDING' AND session_id IN (" + placeholders + ")"
  ).bind(...sessionIds).all();

  const statusByStudent = new Map();
  const statusRank = status => ["APPROVED_GPS", "APPROVED_MANUAL"].includes(status) ? 3 :
    ["PENDING_MANUAL", "PENDING"].includes(status) ? 2 : 0;
  function saveStatus(classValue, matricValue, status, checkedInAt, bkpSyncStatus) {
    const key = String(classValue || "").toUpperCase() + "|" + String(matricValue || "").toUpperCase();
    const previous = statusByStudent.get(key);
    if (!previous || statusRank(status) > statusRank(previous.attendanceStatus)) {
      statusByStudent.set(key, { attendanceStatus: status, checkedInAt: checkedInAt || null, bkpSyncStatus: bkpSyncStatus || null });
    }
  }
  for (const row of attendanceRows.results || []) {
    saveStatus(row.class_code, row.matric, row.status, row.checked_in_at, row.bkp_sync_status);
  }
  for (const row of reviewRows.results || []) {
    saveStatus(row.class_code, row.matric, "PENDING", row.requested_at, null);
  }

  const now = Date.now();
  const classes = [];
  const overallStudents = new Map();
  for (const [code, classSessions] of byClass.entries()) {
    const roster = (rosterRows.results || []).filter(row => String(row.classCode).toUpperCase() === code);
    const isFinished = classSessions.every(session =>
      ["CLOSED", "FINALIZED"].includes(String(session.status || "").toUpperCase()) ||
      (Number.isFinite(Date.parse(session.close_at || session.ends_at || "")) &&
       Date.parse(session.close_at || session.ends_at) <= now)
    );
    const hasStarted = classSessions.some(session =>
      Number.isFinite(Date.parse(session.starts_at || "")) && Date.parse(session.starts_at) <= now
    );
    const students = roster.map(student => {
      const record = statusByStudent.get(code + "|" + String(student.matric).toUpperCase()) || {};
      const attendanceStatus = record.attendanceStatus || "";
      const present = ["APPROVED_GPS", "APPROVED_MANUAL"].includes(attendanceStatus);
      const pending = ["PENDING_MANUAL", "PENDING"].includes(attendanceStatus);
      const status = present ? "PRESENT" : pending ? "PENDING" :
        isFinished ? "ABSENT" : hasStarted ? "NOT_RECORDED" : "NOT_STARTED";
      const output = {
        matric: student.matric, fullName: student.fullName, status,
        checkedInAt: record.checkedInAt || null, bkpSyncStatus: record.bkpSyncStatus || null
      };
      const previous = overallStudents.get(student.matric);
      const rank = value => value === "PRESENT" ? 4 : value === "PENDING" ? 3 :
        value === "ABSENT" ? 2 : value === "NOT_RECORDED" ? 1 : 0;
      if (!previous || rank(status) > rank(previous.status)) overallStudents.set(student.matric, output);
      return output;
    });
    const present = students.filter(student => student.status === "PRESENT").length;
    const pending = students.filter(student => student.status === "PENDING").length;
    const absent = students.filter(student => student.status === "ABSENT").length;
    const notRecorded = students.filter(student => ["NOT_RECORDED", "NOT_STARTED"].includes(student.status)).length;
    const total = students.length;
    const starts = classSessions.map(session => session.starts_at).filter(Boolean).sort();
    const ends = classSessions.map(session => session.ends_at).filter(Boolean).sort();
    classes.push({
      classCode: code, total, present, pending, absent, notRecorded,
      attendanceRate: total ? Math.round(present / total * 1000) / 10 : 0,
      isFinished, hasStarted, sessionCount: classSessions.length,
      startsAt: starts[0] || null, endsAt: ends[ends.length - 1] || null,
      students: classCode ? students : undefined
    });
  }
  classes.sort((a, b) => a.classCode.localeCompare(b.classCode));

  const unique = [...overallStudents.values()];
  const total = unique.length;
  const present = unique.filter(student => student.status === "PRESENT").length;
  const pending = unique.filter(student => student.status === "PENDING").length;
  const absent = unique.filter(student => student.status === "ABSENT").length;
  const notRecorded = unique.filter(student => ["NOT_RECORDED", "NOT_STARTED"].includes(student.status)).length;
  return json({
    ok: true, date, sessionType: type,
    mode: type === "LECTURE" && !classCode ? "OVERALL" : "CLASS",
    totals: {
      total, present, pending, absent, notRecorded,
      attendanceRate: total ? Math.round(present / total * 1000) / 10 : 0
    },
    classes,
    message: ""
  }, 200, requestId);
}

const REPORT_QUERIES = {
  attendance: "SELECT a.session_id, s.session_date, a.class_code, a.session_type, a.matric, a.full_name, a.status, a.checked_in_at, a.bkp_sync_status " +
    "FROM attendance a JOIN sessions s ON s.id = a.session_id WHERE (? = '' OR s.session_date = ?) " +
    "ORDER BY a.checked_in_at DESC, a.id LIMIT 100 OFFSET ?",
  alerts: "SELECT n.session_id, s.session_date, s.class_code, s.session_type, n.matric, st.full_name, n.created_at, " +
    "CASE WHEN a.id IS NULL THEN 'BELUM HADIR' ELSE 'DIREKODKAN' END AS status " +
    "FROM non_checkin_alerts n JOIN sessions s ON s.id = n.session_id JOIN students st ON st.matric = n.matric " +
    "LEFT JOIN attendance a ON a.session_id = n.session_id AND a.matric = n.matric " +
    "WHERE (? = '' OR s.session_date = ?) ORDER BY n.created_at DESC, n.session_id, n.matric LIMIT 100 OFFSET ?",
  sync: "SELECT id, event_type, status, attempts, created_at, next_attempt_at, last_error FROM sync_outbox " +
    "WHERE status IN ('RETRY','REVIEW','DEAD') ORDER BY created_at DESC, id LIMIT 100 OFFSET ?",
  audit: "SELECT actor, action, entity_type, entity_id, details_json, created_at FROM audit_log ORDER BY created_at DESC, id LIMIT 100 OFFSET ?",
  sessions: "SELECT id, class_code, session_type, session_date, starts_at, close_at, " +
    "CASE WHEN status = 'OPEN' AND close_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now') THEN 'CLOSED' ELSE status END AS status FROM sessions " +
    "WHERE (? = '' OR session_date = ?) ORDER BY starts_at DESC, id LIMIT 100 OFFSET ?",
  roster: "SELECT matric, full_name, email, active FROM students ORDER BY matric LIMIT 100 OFFSET ?"
};

async function adminReport(request, db, requestId) {
  const params = new URL(request.url).searchParams;
  const report = params.get("report") || "attendance";
  const date = params.get("date") || "";
  const offset = Number(params.get("offset") || 0);
  if (!Object.hasOwn(REPORT_QUERIES, report) || !Number.isSafeInteger(offset) || offset < 0 ||
      (date && !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
    return fail("Parameter laporan tidak sah.", 400, requestId, "INVALID_REPORT");
  }
  const args = ["attendance", "alerts", "sessions"].includes(report) ? [date, date, offset] : [offset];
  const rows = await db.prepare(REPORT_QUERIES[report]).bind(...args).all();
  return json({ ok: true, records: rows.results }, 200, requestId);
}

async function adminMarkPresent(request, db, requestId, adminEmail) {
  const body = await readJson(request);
  const matric = String(body.matric || "").trim().toUpperCase();
  const sessionId = String(body.sessionId || "").trim();
  const note = String(body.note || "").trim().slice(0, 500);
  if (!MATRIC_RE.test(matric) || !sessionId || !note) {
    return fail("Masukkan sesi, nombor matrik dan sebab pengesahan.", 400, requestId, "INVALID_OVERRIDE");
  }
  const session = await resolveSession(sessionId, db);
  if (!session || session.status === "CANCELLED" || session.starts_at > new Date().toISOString()) {
    return fail("Sesi tidak sah.", 404, requestId, "SESSION_NOT_FOUND");
  }
  const student = await db.prepare(
    "SELECT s.full_name FROM students s JOIN enrolments e ON s.matric = e.matric " +
    "WHERE s.matric = ? AND s.active = 1 AND e.active = 1 AND e.class_code = ? AND e.session_type = ?"
  ).bind(matric, session.class_code, session.session_type).first();
  if (!student) return fail("Pelajar tidak berdaftar untuk kelas ini.", 403, requestId, "NOT_ENROLLED");
  await ensureSessionRow(db, session, adminEmail);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const payload = {
    attendanceId: id, sessionId, matric, fullName: student.full_name, classCode: session.class_code,
    sessionType: session.session_type, sessionDate: session.session_date, ruleId: session.rule_id || "",
    startsAt: session.starts_at, endsAt: session.ends_at, openFrom: session.open_from, closeAt: session.close_at,
    notes: session.notes, checkedInAt: now, status: "APPROVED_MANUAL", manual: !!session.is_manual,
    replacementForDates: JSON.parse(session.replacement_dates_json), bkpTargetRule: session.bkp_target_rule
  };
  const results = await db.batch([
    db.prepare(
      "INSERT INTO attendance (id, session_id, matric, full_name, class_code, session_type, checked_in_at, status, notes) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 'APPROVED_MANUAL', ?) ON CONFLICT(session_id, matric) DO NOTHING"
    ).bind(id, sessionId, matric, student.full_name, session.class_code, session.session_type, now, note),
    db.prepare(
      "INSERT INTO sync_outbox (id, dedupe_key, event_type, payload_json, created_at, next_attempt_at) " +
      "SELECT ?, ?, 'BKP_MARK_PRESENT', ?, ?, ? FROM attendance WHERE id = ?"
    ).bind(crypto.randomUUID(), "attendance:" + id, JSON.stringify(payload), now, now, id),
    db.prepare(
      "INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json, created_at) " +
      "SELECT ?, ?, 'ADMIN_MARK_PRESENT', 'ATTENDANCE', id, ?, ? FROM attendance WHERE id = ?"
    ).bind(crypto.randomUUID(), adminEmail, JSON.stringify({ note }), now, id),
    db.prepare(
      "UPDATE manual_review SET decision = 'APPROVED', decided_by = ?, decided_at = ?, admin_note = ? " +
      "WHERE session_id = ? AND matric = ? AND decision = 'PENDING' AND EXISTS (SELECT 1 FROM attendance WHERE id = ?)"
    ).bind(adminEmail, now, note, sessionId, matric, id)
  ]);
  return json({ ok: true, status: results[0].meta.changes ? "RECORDED" : "ALREADY_RECORDED" }, 200, requestId);
}

export async function onRequest(context) {
  const request = context.request;
  const env = context.env;
  const db = env.DB;
  const requestId = crypto.randomUUID();
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const path = url.pathname.replace(/^\/api\/v1/, "") || "/";

  try {
    if (!db) return fail("D1 database binding DB is not configured.", 503, requestId, "DATABASE_NOT_CONFIGURED");
    if (env.APP_ENV !== "production" || env.DEMO_MODE !== "false") {
      return fail("Production API configuration is not enabled.", 503, requestId, "PRODUCTION_CONFIG_REQUIRED");
    }

    if (method === "GET" && path === "/health") {
      const row = await db.prepare("SELECT 1 AS ok").first();
      const appConfig = await getAppConfig(db);
      return json({
        ok: Number(row && row.ok) === 1,
        app: "SMART ATTENDANCE KMS",
        environment: "production",
        otpDeliveryConfigured: !!(env.GAS_WEBAPP_URL && env.GAS_BRIDGE_SECRET),
        geofenceConfigured: [
          appConfig.LECTURE_LAT || env.LECTURE_LAT,
          appConfig.LECTURE_LNG || env.LECTURE_LNG,
          appConfig.LAB_LAT || env.LAB_LAT,
          appConfig.LAB_LNG || env.LAB_LNG
        ].every(v => v !== undefined && v !== "")
      }, 200, requestId);
    }

    if (method === "POST" && path === "/auth/request-otp") return await requestOtp(request, env, db, requestId);
    if (method === "POST" && path === "/auth/verify-otp") return await verifyOtp(request, env, db, requestId);
    if (method === "GET" && path === "/me") return await getMe(request, env, db, requestId);
    if (method === "GET" && path === "/sessions") return await getSessions(request, env, db, requestId);
    if (method === "POST" && path === "/attendance/check-in") return await checkIn(request, env, db, requestId);
    if (method === "POST" && path === "/attendance/manual-request") return await manualRequest(request, env, db, requestId);

    if ((method === "GET" && path === "/attendance/history") || (method === "POST" && path === "/auth/revoke-device")) {
      return await studentRecords(request, env, db, requestId, path, method);
    }

    if (method === "POST" && (path === "/integrations/roster-sync" || path === "/admin/roster-sync")) return await rosterSync(request, env, db, requestId);

    if (path.startsWith("/admin/") || path === "/admin") {
      let adminEmail;
      try { adminEmail = await requireAdmin(request, env); }
      catch (error) {
        const message = error && error.message ? error.message : "ADMIN_ACCESS_REQUIRED";
        return fail("Akses pentadbir tidak dibenarkan atau belum dikonfigurasi.", 403, requestId, message);
      }
      if (method === "GET" && path === "/admin/attendance-summary") return await adminAttendanceSummary(request, db, requestId);
      if (method === "GET" && path === "/admin/report") return await adminReport(request, db, requestId);
      if (method === "POST" && path === "/admin/attendance/mark-present") return await adminMarkPresent(request, db, requestId, adminEmail);
      if (method === "GET" && path === "/admin/overview") return await adminOverview(db, requestId, adminEmail);
      if (method === "GET" && path === "/admin/classes") return await adminClasses(db, requestId);
      if (method === "GET" && path === "/admin/replacement-dates") return await adminReplacementDates(env, request, requestId);
      if (method === "GET" && path === "/admin/manual-review/pending") return await adminPendingReviews(db, requestId);
      if (method === "GET" && path === "/admin/sessions/open") return await adminOpenSessions(db, requestId);
      if (method === "GET" && path === "/admin/roster") return await adminRoster(db, request, requestId);
      if (method === "POST" && path === "/admin/sessions/manual") return await adminOpenManualSession(env, db, request, requestId, adminEmail);
      if (method === "POST" && path === "/admin/sessions/close") return await adminCloseManualSession(db, request, requestId, adminEmail);
      if (method === "POST" && path === "/admin/manual-review/decision") return await adminDecideManual(db, request, requestId, adminEmail);
      return fail("Admin endpoint not found.", 404, requestId, "NOT_FOUND");
    }

    return fail("API endpoint not found.", 404, requestId, "NOT_FOUND");
  } catch (error) {
    if (error && error.message === "BODY_TOO_LARGE") return fail("Saiz permintaan melebihi had.", 413, requestId, "BODY_TOO_LARGE");
    if (error && error.name === "SyntaxError") return fail("Format JSON tidak sah.", 400, requestId, "INVALID_JSON");
    console.error("SMART ATTENDANCE KMS API error", requestId, error && error.message ? error.message : "internal error");
    return fail("Sistem tidak dapat memproses permintaan ini. Cuba semula sebentar lagi.", 500, requestId, "INTERNAL_ERROR");
  }
}
