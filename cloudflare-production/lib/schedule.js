const TZ = "Asia/Kuala_Lumpur";

export function malaysiaDate(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return p.year + "-" + p.month + "-" + p.day;
}

export function malaysiaWeekday(date) {
  return new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long" })
    .format(date).toUpperCase();
}

export async function getAppConfig(db) {
  const rows = await db.prepare("SELECT config_key, config_value FROM app_config").all();
  const out = {};
  for (const row of rows.results || []) out[String(row.config_key)] = String(row.config_value || "");
  return out;
}

export function isTeachingDateAllowed(dateKey, config) {
  config = config || {};
  if (config.SEMESTER_START && dateKey < config.SEMESTER_START) return false;
  if (config.SEMESTER_END && dateKey > config.SEMESTER_END) return false;
  if (config.TIMETABLE_VALID_FROM && dateKey < config.TIMETABLE_VALID_FROM) return false;
  if (config.TIMETABLE_VALID_UNTIL && dateKey > config.TIMETABLE_VALID_UNTIL) return false;
  const excludedRanges = String(config.EXCLUDED_DATE_RANGES || "").split(";").map(x => x.trim()).filter(Boolean);
  for (const range of excludedRanges) {
    const parts = range.split("..");
    if (parts.length === 2 && dateKey >= parts[0].trim() && dateKey <= parts[1].trim()) return false;
  }
  const holidays = String(config.PUBLIC_HOLIDAY_DATES || "").split(/[;,]/).map(x => x.trim()).filter(Boolean);
  return !holidays.includes(dateKey);
}

export function localDateTimeIso(dateKey, timeText) {
  return new Date(dateKey + "T" + timeText + ":00+08:00").toISOString();
}

export function addMinutes(iso, minutes) {
  return new Date(Date.parse(iso) + Number(minutes || 0) * 60000).toISOString();
}

export function scheduledSession(rule, date) {
  const startsAt = localDateTimeIso(date, rule.start_time);
  const endsAt = localDateTimeIso(date, rule.end_time);
  return {
    id: rule.rule_id + "|" + rule.class_code + "|" + date,
    rule_id: rule.rule_id, class_code: rule.class_code, session_type: rule.session_type,
    session_date: date, starts_at: startsAt, ends_at: endsAt,
    open_from: addMinutes(startsAt, -rule.open_min_before),
    close_at: addMinutes(endsAt, rule.close_min_after),
    status: "OPEN", is_manual: 0, replacement_dates_json: "[]",
    bkp_target_rule: rule.bkp_target_rule, notes: rule.notes || ""
  };
}

export function insertScheduledSession(db, session) {
  return db.prepare(
    "INSERT OR IGNORE INTO sessions " +
    "(id, rule_id, class_code, session_type, session_date, starts_at, ends_at, open_from, close_at, notes, created_by, created_at, bkp_target_rule) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYSTEM', ?, ?)"
  ).bind(session.id, session.rule_id, session.class_code, session.session_type,
    session.session_date, session.starts_at, session.ends_at, session.open_from,
    session.close_at, session.notes, new Date().toISOString(), session.bkp_target_rule);
}

export async function recordNonCheckinAlerts(db, now) {
  const at = now.toISOString();
  const threshold = addMinutes(at, -30);
  const since = addMinutes(at, -1440);
  const config = await getAppConfig(db);
  const statements = [];
  for (const day of [new Date(since), now]) {
    const date = malaysiaDate(day);
    if (!isTeachingDateAllowed(date, config)) continue;
    const rules = await db.prepare(
      "SELECT * FROM session_rules WHERE active = 1 AND weekday = ? " +
      "AND (valid_from IS NULL OR valid_from <= ?) AND (valid_until IS NULL OR valid_until >= ?)"
    ).bind(malaysiaWeekday(day), date, date).all();
    for (const rule of rules.results) {
      const session = scheduledSession(rule, date);
      if (session.starts_at <= at && session.close_at >= since) {
        statements.push(insertScheduledSession(db, session));
      }
    }
  }
  statements.push(db.prepare(
    "INSERT OR IGNORE INTO non_checkin_alerts (session_id, matric, created_at) " +
    "SELECT s.id, e.matric, ? FROM sessions s JOIN enrolments e ON e.class_code = s.class_code " +
    "AND e.session_type = s.session_type AND e.active = 1 JOIN students st ON st.matric = e.matric AND st.active = 1 " +
    "WHERE s.starts_at <= ? AND s.close_at >= ? AND s.status <> 'CANCELLED' " +
    "AND (s.closed_at IS NULL OR s.closed_at >= strftime('%Y-%m-%dT%H:%M:%fZ', s.starts_at, '+30 minutes')) " +
    "AND (s.is_manual = 1 OR (s.session_date IN (SELECT value FROM json_each(?)) " +
    "AND EXISTS (SELECT 1 FROM session_rules r WHERE r.rule_id = s.rule_id AND r.active = 1 " +
    "AND (r.valid_from IS NULL OR r.valid_from <= s.session_date) " +
    "AND (r.valid_until IS NULL OR r.valid_until >= s.session_date)))) " +
    "AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.session_id = s.id AND a.matric = e.matric " +
    "AND a.checked_in_at <= strftime('%Y-%m-%dT%H:%M:%fZ', s.starts_at, '+30 minutes'))"
  ).bind(at, threshold, since, JSON.stringify([malaysiaDate(new Date(since)), malaysiaDate(now)]
    .filter(date => isTeachingDateAllowed(date, config)))));
  await db.batch(statements);
}
