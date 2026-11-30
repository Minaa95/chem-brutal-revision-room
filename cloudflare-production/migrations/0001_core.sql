PRAGMA foreign_keys = ON;

-- Production schema only. This migration intentionally contains no demo or real student rows.
CREATE TABLE IF NOT EXISTS students (
  matric TEXT PRIMARY KEY,
  full_name TEXT NOT NULL,
  email TEXT COLLATE NOCASE,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  claimed_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_students_email
  ON students(email) WHERE email IS NOT NULL AND email <> '';

CREATE TABLE IF NOT EXISTS enrolments (
  matric TEXT NOT NULL,
  class_code TEXT NOT NULL,
  session_type TEXT NOT NULL CHECK (session_type IN ('LECTURE','TUTORIAL','PRACTICAL')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (matric, class_code, session_type),
  FOREIGN KEY (matric) REFERENCES students(matric)
);
CREATE INDEX IF NOT EXISTS idx_enrolments_class
  ON enrolments(class_code, session_type, active);

CREATE TABLE IF NOT EXISTS session_rules (
  rule_id TEXT PRIMARY KEY,
  class_code TEXT NOT NULL,
  session_type TEXT NOT NULL CHECK (session_type IN ('LECTURE','TUTORIAL','PRACTICAL')),
  weekday TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  open_min_before INTEGER NOT NULL DEFAULT 15,
  close_min_after INTEGER NOT NULL DEFAULT 15,
  bkp_target_rule TEXT NOT NULL DEFAULT 'SAME_DATE',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  valid_from TEXT,
  valid_until TEXT,
  notes TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_rules_active
  ON session_rules(active, weekday, valid_from, valid_until);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  rule_id TEXT,
  class_code TEXT NOT NULL,
  session_type TEXT NOT NULL CHECK (session_type IN ('LECTURE','TUTORIAL','PRACTICAL')),
  session_date TEXT NOT NULL,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  open_from TEXT NOT NULL,
  close_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN','CLOSED','CANCELLED','FINALIZED')),
  is_manual INTEGER NOT NULL DEFAULT 0 CHECK (is_manual IN (0,1)),
  replacement_dates_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  UNIQUE(rule_id, session_date)
);
CREATE INDEX IF NOT EXISTS idx_sessions_class_status
  ON sessions(class_code, session_type, status, open_from, close_at);

CREATE TABLE IF NOT EXISTS otp_challenges (
  id TEXT PRIMARY KEY,
  matric TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  otp_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'SENDING'
    CHECK (status IN ('SENDING','PENDING','USED','SUPERSEDED','EXPIRED','LOCKED','SEND_FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  ip_hash TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  verified_at TEXT,
  FOREIGN KEY (matric) REFERENCES students(matric)
);
CREATE INDEX IF NOT EXISTS idx_otp_matric_time
  ON otp_challenges(matric, created_at, status);

CREATE TABLE IF NOT EXISTS devices (
  token_hash TEXT PRIMARY KEY,
  matric TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT,
  FOREIGN KEY (matric) REFERENCES students(matric)
);
CREATE INDEX IF NOT EXISTS idx_devices_matric
  ON devices(matric, revoked_at);

CREATE TABLE IF NOT EXISTS attendance (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  matric TEXT NOT NULL,
  full_name TEXT NOT NULL,
  class_code TEXT NOT NULL,
  session_type TEXT NOT NULL,
  checked_in_at TEXT NOT NULL,
  gps_lat REAL,
  gps_lng REAL,
  gps_accuracy_m REAL,
  distance_m REAL,
  gps_zone TEXT,
  status TEXT NOT NULL
    CHECK (status IN ('APPROVED_GPS','PENDING_MANUAL','APPROVED_MANUAL')),
  bkp_sync_status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (bkp_sync_status IN ('PENDING','PENDING_AUTO_SYNC','SYNCED_AUTO','CONFLICT','REVIEW','SYNC_ERROR','DRY_RUN')),
  notes TEXT,
  UNIQUE(session_id, matric),
  FOREIGN KEY (session_id) REFERENCES sessions(id),
  FOREIGN KEY (matric) REFERENCES students(matric)
);
CREATE INDEX IF NOT EXISTS idx_attendance_session
  ON attendance(session_id, status);
CREATE INDEX IF NOT EXISTS idx_attendance_student
  ON attendance(matric, checked_in_at);

CREATE TABLE IF NOT EXISTS manual_review (
  request_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  matric TEXT NOT NULL,
  full_name TEXT NOT NULL,
  class_code TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  reason TEXT,
  gps_status TEXT,
  gps_accuracy_m REAL,
  gps_distance_m REAL,
  decision TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (decision IN ('PENDING','APPROVED','REJECTED')),
  decided_by TEXT,
  decided_at TEXT,
  admin_note TEXT,
  UNIQUE(session_id, matric),
  FOREIGN KEY (session_id) REFERENCES sessions(id),
  FOREIGN KEY (matric) REFERENCES students(matric)
);
CREATE INDEX IF NOT EXISTS idx_manual_review_pending
  ON manual_review(decision, requested_at);

CREATE TABLE IF NOT EXISTS bkp_mappings (
  class_code TEXT PRIMARY KEY,
  source_workbook_id TEXT NOT NULL,
  source_tab TEXT NOT NULL,
  official_name_col TEXT NOT NULL,
  matric_col TEXT NOT NULL,
  date_header_row INTEGER NOT NULL,
  first_data_row INTEGER NOT NULL,
  last_data_row INTEGER NOT NULL,
  special_rule TEXT NOT NULL DEFAULT 'SAME_DATE',
  notes TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_outbox (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','PROCESSING','SYNCED','RETRY','REVIEW','DEAD')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  next_attempt_at TEXT NOT NULL,
  locked_at TEXT,
  completed_at TEXT,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_ready
  ON sync_outbox(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  details_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created
  ON audit_log(created_at);

CREATE TABLE IF NOT EXISTS app_config (
  config_key TEXT PRIMARY KEY,
  config_value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
