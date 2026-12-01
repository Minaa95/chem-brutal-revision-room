ALTER TABLE otp_challenges ADD COLUMN redemption_id TEXT;
ALTER TABLE sync_outbox ADD COLUMN lease_expires_at TEXT;
ALTER TABLE devices ADD COLUMN local_revoked_at TEXT;

CREATE TABLE non_checkin_alerts (
  session_id TEXT NOT NULL REFERENCES sessions(id),
  matric TEXT NOT NULL REFERENCES students(matric),
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, matric)
);
CREATE INDEX idx_alerts_created ON non_checkin_alerts(created_at);
