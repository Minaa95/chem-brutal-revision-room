/**
 * SMART ATTENDANCE KMS — Cloudflare-to-Apps-Script BKP bridge (V1)
 *
 * Append this file to the existing V11 Apps Script Code.gs project.
 * Then add the dispatch case shown below to externalStudentApiDispatchV10_:
 *
 *   case 'cloudflareSendOtpV1':
 *     return cloudflareSendOtpV1_(args[0] || '', args[1] || '', args[2] || '', args[3] || '');
 *   case 'cloudflareAttendanceBridgeV1':
 *     return cloudflareAttendanceBridgeV1_(args[0] || {}, args[1] || '');
 *
 * Required Script Property:
 *   CLOUDFLARE_INGEST_SECRET = same long random secret configured in the
 *   Cloudflare BKP sync Worker as GAS_BRIDGE_SECRET.
 *
 * This bridge mirrors Cloudflare attendance into the existing ATTENDANCE_LOG,
 * creates the existing BKP_OUTBOX entry, and reuses the proven V11 BKP resolver,
 * conflict checks, verification and retry worker. It never overwrites S/O marks.
 */

/**
 * Send a Cloudflare-generated OTP through the existing Apps Script MailApp quota.
 * The OTP itself is never written to the control spreadsheet or Apps Script cache.
 */
function cloudflareSendOtpV1_(emailInput, nameInput, otpInput, suppliedSecret) {
  var expected = String(PropertiesService.getScriptProperties().getProperty('CLOUDFLARE_INGEST_SECRET') || '');
  var supplied = String(suppliedSecret || '');
  if (!expected || expected.length < 24 || !cloudflareSecretEqualV1_(expected, supplied)) {
    throw new Error('Akses penghantaran OTP tidak dibenarkan.');
  }
  var email = String(emailInput || '').trim().toLowerCase();
  var name = String(nameInput || 'pelajar').trim();
  var otp = String(otpInput || '').trim().toUpperCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || !/^[A-F0-9]{8}$/.test(otp)) {
    throw new Error('Maklumat e-mel atau OTP tidak sah.');
  }
  if (MailApp.getRemainingDailyQuota() < 1) {
    throw new Error('Kuota e-mel pengesahan hari ini telah habis.');
  }
  MailApp.sendEmail({
    to: email,
    subject: 'Kod pengesahan SMART ATTENDANCE KMS',
    name: 'SMART ATTENDANCE KMS',
    body: [
      'Salam ' + (name || 'pelajar') + ',',
      '',
      'Kod pengesahan SMART ATTENDANCE KMS anda ialah:',
      '',
      otp,
      '',
      'Kod ini sah selama 10 minit dan hanya boleh digunakan sekali.',
      'Jika anda tidak meminta kod ini, abaikan e-mel ini.',
      '',
      'SMART ATTENDANCE KMS'
    ].join('\n')
  });
  return { ok: true, message: 'Kod pengesahan telah dihantar.' };
}

function cloudflareAttendanceBridgeV1_(payload, suppliedSecret) {
  var expected = String(PropertiesService.getScriptProperties().getProperty('CLOUDFLARE_INGEST_SECRET') || '');
  var supplied = String(suppliedSecret || '');
  if (!expected || expected.length < 24 || !cloudflareSecretEqualV1_(expected, supplied)) {
    throw new Error('Akses Cloudflare bridge tidak dibenarkan.');
  }

  payload = payload || {};
  var attendanceId = String(payload.attendanceId || '').trim();
  var sessionId = String(payload.sessionId || '').trim();
  var matric = String(payload.matric || '').trim().toUpperCase();
  var fullName = String(payload.fullName || '').trim();
  var classTab = String(payload.classCode || '').trim();
  var type = String(payload.sessionType || '').trim().toUpperCase();
  var sessionDate = String(payload.sessionDate || '').trim();
  var checkedAt = payload.checkedInAt ? new Date(payload.checkedInAt) : now_();
  var status = String(payload.status || '').trim().toUpperCase();

  if (!attendanceId || !sessionId || !/^M[SK]\d{6,}$/.test(matric) ||
      !fullName || !classTab || !['LECTURE','TUTORIAL','PRACTICAL'].includes(type) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate) ||
      isNaN(checkedAt.getTime()) ||
      !['APPROVED_GPS','APPROVED_MANUAL'].includes(status)) {
    throw new Error('Maklumat kehadiran daripada Cloudflare tidak lengkap atau tidak sah.');
  }

  var session = {
    sessionId: sessionId,
    ruleId: String(payload.ruleId || (sessionId.indexOf('|') > -1 ? sessionId.split('|')[0] : 'MANUAL')),
    classTab: classTab,
    type: type,
    date: sessionDate,
    start: payload.startsAt ? new Date(payload.startsAt) : checkedAt,
    end: payload.endsAt ? new Date(payload.endsAt) : checkedAt,
    openFrom: payload.openFrom ? new Date(payload.openFrom) : checkedAt,
    closeAt: payload.closeAt ? new Date(payload.closeAt) : checkedAt,
    notes: String(payload.notes || 'Direkodkan melalui Cloudflare SMART ATTENDANCE KMS.'),
    manual: payload.manual === true || String(payload.manual).toLowerCase() === 'true' || Number(payload.manual) === 1,
    replacementForDates: Array.isArray(payload.replacementForDates) ? payload.replacementForDates : [],
    bkpRule: String(payload.bkpTargetRule || 'SAME_DATE')
  };

  if (session.manual && !session.replacementForDates.length) {
    throw new Error('Sesi gantian tiada tarikh BKP asal yang dipilih. Rekod ditahan untuk semakan.');
  }

  // Preserve the current V11 timetable-derived session details when available.
  if (!session.manual && typeof sessionFromStoredId_ === 'function') {
    var derived = sessionFromStoredId_(sessionId);
    if (derived) {
      derived.notes = session.notes;
      session = derived;
      session.manual = false;
      session.replacementForDates = [];
      session.bkpRule = String(payload.bkpTargetRule || derived.bkpRule || 'SAME_DATE');
    }
  }

  var log = sheet_('ATTENDANCE_LOG');
  var logRows = log.getDataRange().getValues();
  var h = headerMap_(logRows[0]);
  var existingRow = -1;
  for (var i = 1; i < logRows.length; i++) {
    if (String(logRows[i][h.ATTENDANCE_ID] || '') === attendanceId) {
      existingRow = i + 1;
      break;
    }
  }

  ensureSessionRecord_(session);

  if (existingRow < 0) {
    var row = new Array(log.getLastColumn()).fill('');
    row[h.ATTENDANCE_ID] = attendanceId;
    row[h.SESSION_ID] = sessionId;
    row[h.MATRIC_NO] = matric;
    row[h.OFFICIAL_NAME] = fullName;
    row[h.CLASS_TAB] = classTab;
    row[h.CHECKED_AT] = checkedAt;
    row[h.GPS_LAT] = payload.gpsLat == null ? '' : Number(payload.gpsLat);
    row[h.GPS_LNG] = payload.gpsLng == null ? '' : Number(payload.gpsLng);
    row[h.GPS_ACCURACY_M] = payload.gpsAccuracyM == null ? '' : Number(payload.gpsAccuracyM);
    row[h.DISTANCE_M] = payload.distanceM == null ? '' : Number(payload.distanceM);
    row[h.GPS_ZONE] = String(payload.gpsZone || (status === 'APPROVED_MANUAL' ? 'MANUAL_APPROVAL' : ''));
    row[h.STATUS] = status;
    row[h.BKP_SYNC_STATUS] = bkpV1_getMode_() === 'LIVE_AUTO_PRESENT' ? 'PENDING_AUTO_SYNC' : 'DRY_RUN';
    row[h.NOTES] = 'Cloudflare attendance mirror; ' + status;
    log.appendRow(row);
  }

  // Reuse an existing outbox row if this event is retried.
  var outboxId = bkpV1_findOutboxIdForAttendance_(attendanceId);
  if (!outboxId) outboxId = createOutbox_(attendanceId, session, matric);

  if (bkpV1_getMode_() !== 'LIVE_AUTO_PRESENT') {
    return {
      ok: true,
      accepted: true,
      attendanceId: attendanceId,
      outboxId: outboxId,
      bkpStatus: 'DRY_RUN',
      message: 'Kehadiran diterima tetapi BKP_SYNC_MODE bukan LIVE_AUTO_PRESENT.'
    };
  }

  bkpV1_queueOutbox_(outboxId);
  var sync = bkpV1_tryImmediateSync_(outboxId);
  return {
    ok: true,
    accepted: true,
    attendanceId: attendanceId,
    outboxId: outboxId,
    bkpStatus: String(sync && sync.status || 'PENDING_AUTO_SYNC'),
    message: String(sync && sync.message || 'Kehadiran diterima; BKP akan dicuba semula oleh worker.')
  };
}

function cloudflareSecretEqualV1_(a, b) {
  a = String(a || '');
  b = String(b || '');
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
