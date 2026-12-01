/**
 * SMART ATTENDANCE KMS — Cloudflare roster and timetable sync (V1)
 *
 * Paste this file into the EXISTING Apps Script project containing V11.
 * It reads the private control database and sends roster/schedule metadata,
 * official student email bindings and active legacy DEVICE HASHES to the
 * separate private Cloudflare production D1 database over authenticated HTTPS.
 * It never sends raw device tokens, OTP hashes, attendance history or absence documents.
 *
 * Required Script Properties:
 *   CLOUDFLARE_PRODUCTION_API_URL = https://YOUR-PRODUCTION-PAGES-DOMAIN
 *   CLOUDFLARE_ROSTER_SYNC_SECRET = same secret configured in Cloudflare
 *
 * Run cloudflareRosterSyncV1() manually after the production database is ready.
 */

function cloudflareRosterSyncV1() {
  var props = PropertiesService.getScriptProperties();
  var baseUrl = String(props.getProperty('CLOUDFLARE_PRODUCTION_API_URL') || '').replace(/\/+$/, '');
  var secret = String(props.getProperty('CLOUDFLARE_ROSTER_SYNC_SECRET') || '');
  if (!baseUrl || !secret || secret.length < 24) {
    throw new Error('Tetapkan CLOUDFLARE_PRODUCTION_API_URL dan CLOUDFLARE_ROSTER_SYNC_SECRET dalam Script Properties.');
  }

  var ss = SpreadsheetApp.openById(APP.DB_ID);
  function tabRows(name) {
    var sh = ss.getSheetByName(name);
    if (!sh) throw new Error('Tab kawalan tidak ditemui: ' + name);
    return sh.getDataRange().getValues();
  }
  function headers(row) {
    var out = {};
    row.forEach(function(v, i) { out[String(v || '').trim()] = i; });
    return out;
  }
  function active(v) {
    return String(v).trim().toUpperCase() === 'TRUE';
  }
  function timeText(v) {
    if (v instanceof Date && !isNaN(v.getTime())) {
      return Utilities.formatDate(v, APP.TZ, 'HH:mm');
    }
    var s = String(v || '').trim();
    var match = s.match(/^(\d{1,2}):(\d{2})/);
    return match ? ('0' + match[1]).slice(-2) + ':' + match[2] : s;
  }

  var configRows = tabRows('CONFIG');
  var config = {};
  function configText(key, value) {
    if (value instanceof Date && !isNaN(value.getTime())) {
      var dateKeys = ['SEMESTER_START','SEMESTER_END','TIMETABLE_VALID_FROM','TIMETABLE_VALID_UNTIL','PUBLIC_HOLIDAY_DATES'];
      if (dateKeys.indexOf(key) !== -1) return Utilities.formatDate(value, APP.TZ, 'yyyy-MM-dd');
    }
    return String(value == null ? '' : value).trim();
  }
  if (configRows.length) {
    var ch = headers(configRows[0]);
    configRows.slice(1).forEach(function(r) {
      var key = String(r[ch.KEY] || '').trim();
      config[key] = configText(key, r[ch.VALUE]);
    });
  }

  var appConfig = {};
  [
    'TIMEZONE', 'SEMESTER_START', 'SEMESTER_END',
    'GPS_ACCURACY_MAX_M', 'GEOFENCE_RADIUS_M',
    'LECTURE_LAT', 'LECTURE_LNG', 'LAB_LAT', 'LAB_LNG',
    'EXCLUDED_DATE_RANGES', 'PUBLIC_HOLIDAY_DATES',
    'TIMETABLE_VALID_FROM', 'TIMETABLE_VALID_UNTIL'
  ].forEach(function(key) {
    if (config[key] !== undefined) appConfig[key] = config[key];
  });

  var masterRows = tabRows('STUDENT_MASTER');
  var mh = headers(masterRows[0]);
  var students = masterRows.slice(1).map(function(r) {
    return {
      matric: String(r[mh.MATRIC_NO] || '').trim().toUpperCase(),
      fullName: String(r[mh.OFFICIAL_NAME] || '').trim(),
      email: String(r[mh.GOOGLE_EMAIL] || '').trim().toLowerCase(),
      active: active(r[mh.ACTIVE])
    };
  }).filter(function(s) { return /^M[SK]\d{6,}$/.test(s.matric) && s.fullName; });


  // Import only active, V11-verified device HASHES. Raw bearer tokens and OTPs
  // are never read or sent. A device must still match its active student's
  // current official email, exactly as V11 validates it.
  var studentByMatric = {};
  students.forEach(function(s) { studentByMatric[s.matric] = s; });
  var deviceRows = tabRows('STUDENT_DEVICES');
  var dh = headers(deviceRows[0]);
  function isoDate(value) {
    if (value instanceof Date && !isNaN(value.getTime())) return value.toISOString();
    var parsed = new Date(value);
    return !isNaN(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
  }
  var devices = deviceRows.slice(1).map(function(r) {
    var matric = String(r[dh.MATRIC_NO] || '').trim().toUpperCase();
    var email = String(r[dh.EMAIL] || '').trim().toLowerCase();
    var student = studentByMatric[matric];
    return {
      tokenHash: String(r[dh.TOKEN_HASH] || '').trim(),
      matric: matric,
      email: email,
      userAgent: String(r[dh.USER_AGENT] || '').slice(0, 250),
      createdAt: isoDate(r[dh.CREATED_AT]),
      lastSeenAt: isoDate(r[dh.LAST_USED_AT]),
      active: active(r[dh.ACTIVE]) && !!student && student.active &&
        !!student.email && student.email === email
    };
  }).filter(function(d) {
    return !!studentByMatric[d.matric] && /^[A-Za-z0-9+/]{43}=$/.test(d.tokenHash) &&
      /^M[SK]\d{6,}$/.test(d.matric) && d.email;
  });

  var enrolRows = tabRows('STUDENT_ENROLMENTS');
  var eh = headers(enrolRows[0]);
  var enrolments = enrolRows.slice(1).map(function(r) {
    return {
      matric: String(r[eh.MATRIC_NO] || '').trim().toUpperCase(),
      classCode: String(r[eh.CLASS_TAB] || '').trim(),
      sessionType: String(r[eh.SESSION_TYPE] || '').trim().toUpperCase(),
      active: active(r[eh.ACTIVE])
    };
  }).filter(function(e) { return e.matric && e.classCode && e.sessionType; });

  var ruleRows = tabRows('SESSION_RULES');
  var rh = headers(ruleRows[0]);
  var sessionRules = ruleRows.slice(1).map(function(r) {
    return {
      ruleId: String(r[rh.RULE_ID] || '').trim(),
      classCode: String(r[rh.CLASS_TAB] || '').trim(),
      sessionType: String(r[rh.SESSION_TYPE] || '').trim().toUpperCase(),
      weekday: String(r[rh.WEEKDAY] || '').trim().toUpperCase(),
      startTime: timeText(r[rh.START_TIME]),
      endTime: timeText(r[rh.END_TIME]),
      openMinBefore: Number(r[rh.OPEN_MIN_BEFORE] || 15),
      closeMinAfter: Number(r[rh.CLOSE_MIN_AFTER] || 15),
      bkpTargetRule: String(r[rh.BKP_TARGET_RULE] || 'SAME_DATE').trim(),
      active: active(r[rh.ACTIVE]),
      validFrom: config.TIMETABLE_VALID_FROM || '',
      validUntil: config.TIMETABLE_VALID_UNTIL || '',
      notes: String(r[rh.NOTES] || '').trim()
    };
  }).filter(function(r) { return r.ruleId && r.classCode && r.sessionType && r.weekday; });

  var mappingRows = tabRows('BKP_MAPPING');
  var bh = headers(mappingRows[0]);
  var bkpMappings = mappingRows.slice(1).map(function(r) {
    return {
      classCode: String(r[bh.CLASS_TAB] || '').trim(),
      workbookId: String(r[bh.SOURCE_WORKBOOK_ID] || '').trim(),
      sourceTab: String(r[bh.SOURCE_TAB] || '').trim(),
      nameCol: String(r[bh.OFFICIAL_NAME_COL] || 'B').trim(),
      matricCol: String(r[bh.MATRIC_COL] || 'C').trim(),
      dateHeaderRow: Number(r[bh.DATE_HEADER_ROW] || 11),
      firstDataRow: Number(r[bh.FIRST_DATA_ROW] || 12),
      lastDataRow: Number(r[bh.LAST_DATA_ROW] || 209),
      specialRule: String(r[bh.SPECIAL_RULE] || 'SAME_DATE').trim(),
      notes: String(r[bh.NOTES] || '').trim()
    };
  }).filter(function(m) { return m.classCode && m.workbookId && m.sourceTab; });

  var payload = {
    students: students,
    enrolments: enrolments,
    sessionRules: sessionRules,
    bkpMappings: bkpMappings,
    appConfig: appConfig,
    devices: devices
  };

  var response = UrlFetchApp.fetch(baseUrl + '/api/v1/integrations/roster-sync', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-roster-sync-secret': secret },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var status = response.getResponseCode();
  var text = response.getContentText();
  if (status < 200 || status >= 300) {
    throw new Error('Cloudflare roster sync gagal (HTTP ' + status + '): ' + text.substring(0, 500));
  }
  var result = JSON.parse(text);
  if (!result.ok) throw new Error('Cloudflare roster sync tidak berjaya: ' + text.substring(0, 500));

  var report = {
    ok: true,
    students: students.length,
    enrolments: enrolments.length,
    sessionRules: sessionRules.length,
    bkpMappings: bkpMappings.length,
    legacyDeviceRecords: devices.length,
    activeLegacyDevices: devices.filter(function(d) { return d.active; }).length,
    cloudflareWrites: result.writes,
    syncedAt: result.syncedAt
  };
  console.log(JSON.stringify(report));
  return report;
}
